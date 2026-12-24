# Extreme Odds Hunting — Empirical Analysis (story.5064)

Generated: `2026-12-24T19:22:07.754Z` by [`scripts/quant/extreme-odds-analyze.mjs`](../../../scripts/quant/extreme-odds-analyze.mjs).
Source dataset: `3,200` closed resolved 2-outcome sports markets (out of `19,356` clean universe markets), `712,096` tick-level trades from Polymarket Data API v2, `14.58`-day span (`2026-12-10` to `2026-12-24`).
Live taker fee confirmed `20/20` via `/clob-markets`: `fd = {"r":0.05,"e":1,"to":true}` → `0.05 × p × (1 - p)` per share; post-only maker fee `0`.
Case study `itf-smiej1-makhlo1-2026-12-24` (`closed: false`) is **excluded from all aggregate and holdout statistics** and analyzed separately below.

## Headline Findings

- **Unconditional `<= 9¢` (All closed, n=3275, 2621 events)**: win rate **6.9%** (Wilson 95% CI [6.1%, 7.8%]) vs avg entry price **6.2%** → excess **+0.74 pp**, gross touch ROI **+33.1%** (t=1.85).
- **Unconditional `<= 5¢` (All closed, n=3082, 2581 events)**: win rate **3.0%** vs avg entry price **3.0%** → excess **+0.10 pp**, gross touch ROI **+20.8%** (t=1.03).
- **Maker Trade-Through (30s delay, >=$1, fee 0) at `<= 9¢`**: fill rate **77.6%**, conditional win rate **4.5%** vs avg entry **6.9%** → conditional ROI **-35.1%** (EV/opp **-27.2%**).
- **Adverse Selection (`<= 9¢`, d=30s strict trade-through)**: filled win rate **4.5%** (excess -2.36 pp) vs unfilled win rate **15.1%** (excess +11.47 pp) → delta **-10.62 pp** raw / **-13.83 pp** excess!
- **Maker Trade-Through (30s, >=$1) at `<= 5¢`**: fill rate **67.3%**, conditional ROI **-46.4%** (adverse selection Δ=-3.43 pp raw / -5.08 pp excess).
- **Taker + Live Fee (`<= 9¢`, cap +2¢)**: fill rate **57.7%**, conditional net ROI **+7.1%** (avg fee 0.30¢/sh).
- **Chronological Event Split**: Discovery **1763 events / 2036 markets** (older 65%) · Holdout **950 events / 1164 markets** (newest 35%, cutoff `2026-12-19T14:53:32.000Z`). **87 Discovery trials** counted → multiple-testing threshold **t ≥ 3.2511** (z=2) / **t ≥ 3.2511** (z=3).
- **Holdout `<= 9¢` Unfiltered**: gross **+38.9%**, maker30 through **-25.2%**.
- **Derek's Prior (`<=9¢, pg>=35%, rem>=50%`) Holdout**: n=87 (85 ev), gross **+60.7%**, maker30 through **-27.7%** (verdict: **NEGATIVE**).

## Data Hygiene & Caveats

- `stageB.ok`: 3185/3200 closed markets (15 never hit `<= 15¢` in Stage A).
- Truncated trade pages (max 3 pages): 21 markets · Delayed close (>12h): 46 markets · Missing `gameStartTime`: 3 markets.
- Pre-game anchor coverage (`<= 9¢` hits): closing trade `2889`, prices-history `383`, missing `3`.
- Both sides hit `<= 9¢` in **219** / 3056 markets (7.2%); all SEs/t-stats cluster by `eventSlug`.
- `other` sport reclassification: 473 of 473 markets mapped cleanly to soccer, darts, hockey, rugby, esports, chess, mma-boxing, volleyball, or football using `league`.
- Sensitivity check (drop delayed close, truncated trades, missing start): n=3199, gross ROI **+27.7%**, maker30 through **-37.6%**.
- Sensitivity check (first side only per market): n=3056, gross ROI **+33.3%**, maker30 through **-35.1%**.

## 1. Cumulative Threshold Table (All Closed)

| Thresh | n (ev) | Win% | 95% CI | Avg p0 | Excess | Gross ROI (t) | Ex-Best-3 | M30 Fill | M30 Cond ROI (t) | M30 EV/opp | Taker+Fee Cap2c |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| <=12¢ | 3378 (2634) | 9.1% | [8.1%, 10.1%] | 8.4% | +0.61 pp | +26.8% (1.62) | +6.2% | 81.3% | -30.9% (-5.65) | -25.2% | +9.1% |
| <=10¢ | 3315 (2627) | 7.7% | [6.9%, 8.7%] | 7.1% | +0.64 pp | +31.4% (1.80) | +10.4% | 79.3% | -30.6% (-4.78) | -24.3% | +4.7% |
| <=9¢ | 3275 (2621) | 6.9% | [6.1%, 7.8%] | 6.2% | +0.74 pp | +33.1% (1.85) | +11.8% | 77.6% | -35.1% (-5.25) | -27.2% | +7.1% |
| <=8¢ | 3240 (2617) | 6.1% | [5.3%, 7.0%] | 5.5% | +0.59 pp | +31.2% (1.72) | +9.7% | 76.3% | -37.6% (-5.30) | -28.7% | -0.6% |
| <=7¢ | 3199 (2609) | 5.3% | [4.6%, 6.1%] | 4.7% | +0.64 pp | +35.5% (1.88) | +13.7% | 74.1% | -35.8% (-4.58) | -26.5% | -11.5% |
| <=6¢ | 3138 (2598) | 4.1% | [3.5%, 4.9%] | 3.7% | +0.37 pp | +28.8% (1.48) | +6.6% | 70.8% | -43.1% (-5.13) | -30.5% | -7.6% |
| <=5¢ | 3082 (2581) | 3.0% | [2.5%, 3.7%] | 3.0% | +0.10 pp | +20.8% (1.03) | -1.8% | 67.3% | -46.4% (-5.17) | -31.3% | -22.8% |
| <=4¢ | 3046 (2569) | 2.4% | [1.9%, 3.0%] | 2.3% | +0.17 pp | +17.9% (0.86) | -5.0% | 62.9% | -52.9% (-5.55) | -33.3% | -24.3% |
| <=3¢ | 3004 (2555) | 1.8% | [1.4%, 2.3%] | 1.6% | +0.17 pp | +13.6% (0.63) | -9.6% | 57.8% | -51.1% (-4.23) | -29.5% | -36.8% |
| <=2¢ | 2937 (2539) | 1.0% | [0.7%, 1.5%] | 1.0% | +0.00 pp | -8.6% (-0.39) | -32.3% | 50.8% | -64.7% (-4.71) | -32.9% | -37.3% |
| <=1¢ | 2835 (2495) | 0.4% | [0.2%, 0.7%] | 0.4% | +0.03 pp | -35.2% (-1.54) | -65.4% | 31.8% | -65.5% (-3.30) | -20.8% | -73.4% |

## 2. Disjoint Price-Band Calibration (All Closed)

> First print in `[lo, hi)` per market-side. Non-overlapping within each band; a losing side may appear in multiple bands as it declines.

| Band | n (ev) | Win% | 95% CI | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [0.001, 0.01) | 2565 (2277) | 0.3% | [0.1%, 0.6%] | 0.3% | -0.05 pp | -47.8% | 27.8% | -84.4% |
| [0.01, 0.02) | 1944 (1771) | 1.3% | [0.9%, 1.9%] | 1.3% | +0.03 pp | -0.4% | 64.5% | -61.9% |
| [0.02, 0.03) | 1325 (1232) | 2.4% | [1.7%, 3.4%] | 2.2% | +0.18 pp | +8.3% | 75.2% | -44.8% |
| [0.03, 0.04) | 1170 (1103) | 3.2% | [2.3%, 4.3%] | 3.1% | +0.01 pp | +0.2% | 82.1% | -46.5% |
| [0.04, 0.05) | 1119 (1044) | 3.7% | [2.7%, 4.9%] | 4.1% | -0.44 pp | -11.5% | 85.0% | -41.5% |
| [0.05, 0.07) | 1178 (1096) | 7.0% | [5.6%, 8.6%] | 5.7% | +1.28 pp | +21.2% | 84.6% | -46.5% |
| [0.07, 0.09) | 1010 (951) | 7.8% | [6.3%, 9.6%] | 7.7% | +0.11 pp | +2.2% | 88.9% | -33.3% |
| [0.09, 0.12] | 2041 (1722) | 11.0% | [9.7%, 12.5%] | 11.0% | +0.06 pp | +1.3% | 91.4% | -25.6% |

## 3. Adverse Selection & Fill Mechanics (All Closed, `<= 9¢` & `<= 5¢`)

| Thresh | Delay | Mode | Fill% | Filled Win% (Avg p) | Unfilled Win% (Avg p) | Δ Win% | Δ Excess | Cond ROI | EV/opp |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| <=9¢ | 15s | touch1 | 79.4% | 5.1% (6.8%) | 13.9% (3.6%) | -8.85 pp | -12.08 pp | -24.3% | -19.3% |
| <=9¢ | 15s | through1 | 78.3% | 4.7% (6.9%) | 14.8% (3.6%) | -10.05 pp | -13.32 pp | -32.5% | -25.4% |
| <=9¢ | 15s | passiveThrough1 | 67.8% | 5.0% (7.2%) | 10.9% (4.1%) | -5.90 pp | -9.01 pp | -28.1% | -19.1% |
| <=9¢ | 15s | through5 | 66.3% | 4.6% (7.2%) | 11.4% (4.2%) | -6.81 pp | -9.73 pp | -36.4% | -24.1% |
| <=9¢ | 30s | touch1 | 78.5% | 4.9% (6.8%) | 14.3% (3.7%) | -9.46 pp | -12.63 pp | -27.2% | -21.3% |
| <=9¢ | 30s | through1 | 77.6% | 4.5% (6.9%) | 15.1% (3.7%) | -10.62 pp | -13.83 pp | -35.1% | -27.2% |
| <=9¢ | 30s | passiveThrough1 | 66.4% | 4.8% (7.2%) | 11.0% (4.2%) | -6.15 pp | -9.18 pp | -30.4% | -20.2% |
| <=9¢ | 30s | through5 | 65.5% | 4.5% (7.2%) | 11.5% (4.3%) | -7.03 pp | -9.92 pp | -37.9% | -24.9% |
| <=9¢ | 60s | touch1 | 77.2% | 4.8% (6.9%) | 14.1% (3.8%) | -9.29 pp | -12.36 pp | -31.4% | -24.2% |
| <=9¢ | 60s | through1 | 76.5% | 4.4% (6.9%) | 14.9% (3.8%) | -10.50 pp | -13.58 pp | -36.1% | -27.6% |
| <=9¢ | 60s | passiveThrough1 | 64.2% | 4.8% (7.2%) | 10.8% (4.3%) | -6.01 pp | -8.90 pp | -31.1% | -20.0% |
| <=9¢ | 60s | through5 | 63.9% | 4.3% (7.2%) | 11.6% (4.4%) | -7.34 pp | -10.13 pp | -40.6% | -26.0% |
| <=5¢ | 15s | touch1 | 69.9% | 2.0% (3.4%) | 5.5% (1.8%) | -3.50 pp | -5.12 pp | -41.7% | -29.1% |
| <=5¢ | 15s | through1 | 67.9% | 1.9% (3.5%) | 5.5% (1.8%) | -3.55 pp | -5.21 pp | -46.9% | -31.8% |
| <=5¢ | 15s | passiveThrough1 | 50.6% | 2.2% (3.7%) | 3.9% (2.2%) | -1.63 pp | -3.18 pp | -36.8% | -18.6% |
| <=5¢ | 15s | through5 | 51.5% | 1.8% (3.7%) | 4.3% (2.2%) | -2.52 pp | -4.02 pp | -51.3% | -26.4% |
| <=5¢ | 30s | touch1 | 68.9% | 2.0% (3.4%) | 5.4% (1.9%) | -3.44 pp | -5.04 pp | -42.0% | -28.9% |
| <=5¢ | 30s | through1 | 67.3% | 1.9% (3.5%) | 5.4% (1.8%) | -3.43 pp | -5.08 pp | -46.4% | -31.3% |
| <=5¢ | 30s | passiveThrough1 | 49.0% | 2.3% (3.7%) | 3.8% (2.2%) | -1.44 pp | -2.95 pp | -34.8% | -17.1% |
| <=5¢ | 30s | through5 | 50.5% | 1.9% (3.7%) | 4.3% (2.2%) | -2.40 pp | -3.87 pp | -50.4% | -25.4% |
| <=5¢ | 60s | touch1 | 66.7% | 1.9% (3.5%) | 5.4% (1.9%) | -3.47 pp | -5.00 pp | -47.4% | -31.7% |
| <=5¢ | 60s | through1 | 65.6% | 1.9% (3.5%) | 5.3% (1.9%) | -3.40 pp | -4.99 pp | -47.5% | -31.2% |
| <=5¢ | 60s | passiveThrough1 | 46.0% | 2.3% (3.7%) | 3.7% (2.3%) | -1.34 pp | -2.77 pp | -34.1% | -15.7% |
| <=5¢ | 60s | through5 | 48.6% | 1.9% (3.7%) | 4.1% (2.3%) | -2.17 pp | -3.60 pp | -48.5% | -23.6% |

### Price-Band-Controlled Adverse Selection (All Closed, d=30s strict trade-through)

| Band | n | Fill% | Filled Win% (Avg p) | Unfilled Win% (Avg p) | Δ Win% | Δ Excess | M30 Cond ROI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [0.001, 0.01) | 2565 | 27.8% | 0.1% (0.6%) | 0.3% (0.2%) | -0.18 pp | -0.55 pp | -84.4% |
| [0.01, 0.02) | 1944 | 64.5% | 0.5% (1.3%) | 2.7% (1.2%) | -2.27 pp | -2.42 pp | -61.9% |
| [0.02, 0.03) | 1325 | 75.2% | 1.3% (2.3%) | 5.8% (2.2%) | -4.47 pp | -4.57 pp | -44.8% |
| [0.03, 0.04) | 1170 | 82.1% | 1.7% (3.1%) | 10.0% (3.2%) | -8.38 pp | -8.38 pp | -46.5% |
| [0.04, 0.05) | 1119 | 85.0% | 2.4% (4.1%) | 10.7% (4.1%) | -8.30 pp | -8.31 pp | -41.5% |
| [0.05, 0.07) | 1178 | 84.6% | 3.1% (5.7%) | 28.0% (5.6%) | -24.91 pp | -25.01 pp | -46.5% |
| [0.07, 0.09) | 1010 | 88.9% | 5.1% (7.7%) | 29.5% (7.6%) | -24.34 pp | -24.45 pp | -33.3% |
| [0.09, 0.12] | 2041 | 91.4% | 8.1% (11.0%) | 42.3% (10.8%) | -34.19 pp | -34.39 pp | -25.6% |

## 4. Frozen Holdout Scorecard (N = 87 Discovery trials, t_crit = 3.2511)

| Rule | Role | Disc n (ev) | Disc M30 ROI | Hold n (ev) | Hold Gross ROI (t) | Hold M30 Fill | Hold M30 ROI (t) | Sign-Flip p | DSR | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Unfiltered <= 9¢ | baseline | 2075 (1704) | -40.4% | 1200 (917) | +38.9% (2.30) | 74.7% | -25.2% (-2.29) | 0.9901 | 0.000 | **NEGATIVE** |
| Unfiltered <= 5¢ | baseline | 1960 (1683) | -47.2% | 1122 (898) | +35.1% (1.56) | 63.5% | -44.9% (-3.03) | 0.9993 | 0.000 | **NEGATIVE** |
| Derek Prior (<=9¢, pg>=35%, rem>=50%) | prior | 145 (141) | -55.2% | 87 (85) | +60.7% (1.12) | 83.9% | -27.7% (-0.77) | 0.7586 | 0.000 | **NEGATIVE** |
| Derek Prior Strict (<=5¢, pg>=35%, rem>=50%) | prior | 88 (87) | -100.0% | 51 (50) | +171.9% (1.44) | 80.4% | +123.6% (0.97) | 0.1308 | 0.000 | **INCONCLUSIVE** |
| Discovery #1 Maker30 (<=9¢, pg>=65%, rem>=25%) | discovery_best | 51 (51) | +19.2% | 33 (33) | -12.4% (-0.20) | 84.8% | -55.4% (-1.24) | 0.8921 | 0.000 | **UNDERPOWERED** |
| Discovery Liquid (<=9¢, vol>=$25k) | discovery_best | 720 (617) | -18.8% | 392 (325) | +13.8% (0.76) | 93.4% | -9.5% (-0.54) | 0.7067 | 0.000 | **NEGATIVE** |
| Discovery Early (<=9¢, rem>=75%) | discovery_best | 402 (387) | -25.4% | 225 (212) | +37.3% (1.09) | 86.2% | -22.6% (-0.87) | 0.7949 | 0.000 | **NEGATIVE** |
| Smiej League Check (<=9¢, tennis-itf) | diagnostic | 282 (269) | -66.2% | 74 (70) | -19.4% (-0.50) | 90.5% | -81.3% (-4.43) | 1.0000 | 0.000 | **NEGATIVE** |

## 5. Pre-Game Odds & Point-in-Time Time Remaining (`<= 9¢`, All Closed)

| Pre-Game Prob | n (ev) | Win% | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| <0.20 | 773 (737) | 6.1% | 5.6% | +0.43 pp | +84.1% | 82.0% | -41.6% |
| 0.20-0.35 | 779 (759) | 7.8% | 6.7% | +1.18 pp | +18.5% | 81.5% | -28.4% |
| 0.35-0.50 | 650 (623) | 7.8% | 6.2% | +1.68 pp | +34.2% | 75.4% | -40.7% |
| 0.50-0.65 | 593 (558) | 4.7% | 6.1% | -1.37 pp | -10.9% | 73.9% | -51.2% |
| >=0.65 | 477 (467) | 8.0% | 6.3% | +1.68 pp | +25.7% | 72.3% | -6.7% |
| unknown | 3 (2) | 33.3% | 4.6% | +28.70 pp | +270.4% | 0.0% | — |

| Est. Rem Frac (PIT) | n (ev) | Win% | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| >=0.75 | 627 (599) | 8.9% | 6.1% | +2.81 pp | +31.8% | 86.9% | -24.4% |
| 0.50-0.75 | 443 (427) | 6.8% | 6.7% | +0.10 pp | +17.0% | 86.7% | -29.7% |
| 0.25-0.50 | 614 (582) | 5.2% | 6.5% | -1.34 pp | -13.3% | 85.2% | -50.3% |
| 0.00-0.25 | 1129 (981) | 6.7% | 6.2% | +0.53 pp | +60.6% | 70.8% | -39.9% |
| 0 (overdue) | 459 (418) | 6.8% | 5.1% | +1.62 pp | +43.1% | 63.4% | -21.4% |

> **DIAGNOSTIC / EX-POST / NON-TRADEABLE** (`actualRemFrac` using `closedTime` — look-ahead, excluded from all rules):

| Actual Rem Frac (EX-POST) | n | Win% | Avg p0 | Excess | Gross ROI | M30 Cond ROI |
| --- | --- | --- | --- | --- | --- | --- |
| >=0.75 | 836 | 8.9% | 6.3% | +2.57 pp | +36.6% | -13.1% |
| 0.50-0.75 | 919 | 7.2% | 6.4% | +0.80 pp | +22.2% | -47.1% |
| 0.25-0.50 | 1090 | 6.1% | 6.4% | -0.36 pp | +4.5% | -45.1% |
| <0.25 | 378 | 4.0% | 4.8% | -0.79 pp | +88.6% | -56.1% |

## 6. Sport & Market Type Breakdown (`<= 9¢`, All Closed)

| Sport (normalized) | n (ev) | Win% | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| soccer | 1391 (1145) | 7.3% | 6.5% | +0.80 pp | +29.1% | 81.6% | -28.5% |
| tennis-itf | 356 (339) | 4.8% | 6.4% | -1.65 pp | -29.5% | 86.2% | -69.5% |
| cbb/cwbb | 333 (286) | 8.1% | 5.2% | +2.91 pp | +57.8% | 70.3% | -1.2% |
| nba | 324 (111) | 5.2% | 5.6% | -0.31 pp | +125.7% | 62.0% | -56.1% |
| esports | 263 (236) | 9.9% | 7.1% | +2.75 pp | +36.6% | 88.2% | -39.2% |
| basketball-other | 176 (165) | 4.5% | 5.8% | -1.29 pp | -18.1% | 76.7% | -42.6% |
| hockey | 105 (78) | 6.7% | 5.3% | +1.41 pp | +15.1% | 54.3% | +4.8% |
| football | 98 (52) | 4.1% | 4.7% | -0.63 pp | +27.8% | 50.0% | -100.0% |
| tennis-atp | 97 (90) | 7.2% | 7.1% | +0.17 pp | -11.1% | 93.8% | -43.4% |
| cricket | 42 (38) | 7.1% | 7.9% | -0.78 pp | -4.5% | 97.6% | -2.2% |
| darts | 24 (24) | 0.0% | 4.2% | -4.18 pp | -100.0% | 62.5% | -100.0% |
| tennis-other | 21 (16) | 23.8% | 4.5% | +19.34 pp | +322.0% | 52.4% | +152.5% |
| mma-boxing | 20 (17) | 15.0% | 5.8% | +9.25 pp | +288.9% | 80.0% | +4.2% |
| tennis-wta | 15 (14) | 6.7% | 7.7% | -1.07 pp | -25.9% | 93.3% | -20.6% |
| table-tennis | 5 (5) | 0.0% | 0.5% | -0.47 pp | -100.0% | 0.0% | — |
| rugby | 3 (3) | 0.0% | 3.3% | -3.33 pp | -100.0% | 66.7% | -100.0% |
| chess | 1 (1) | 0.0% | 8.3% | -8.30 pp | -100.0% | 100.0% | -100.0% |
| volleyball | 1 (1) | 0.0% | 2.0% | -2.00 pp | -100.0% | 100.0% | -100.0% |

| Market Type | n (ev) | Win% | Avg p0 | Excess | Gross ROI | M30 Fill | M30 Cond ROI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| moneyline | 2441 (2148) | 7.3% | 6.6% | +0.72 pp | +20.9% | 84.7% | -28.6% |
| spreads | 406 (329) | 5.2% | 4.6% | +0.57 pp | -17.1% | 52.2% | -58.3% |
| totals | 428 (360) | 6.3% | 5.3% | +0.98 pp | +150.0% | 61.4% | -67.2% |

| Volume Bucket | n (ev) | Win% | Avg p0 | Excess | Gross ROI | Ex-Best-3 | M30 Fill | M30 Cond ROI |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| $1k-$5k | 1065 (947) | 4.6% | 5.0% | -0.45 pp | +46.8% | -18.7% | 57.0% | -70.6% |
| $5k-$25k | 1098 (970) | 7.0% | 6.2% | +0.85 pp | +29.9% | +9.0% | 81.8% | -33.6% |
| $25k-$100k | 662 (590) | 8.5% | 7.0% | +1.47 pp | +24.6% | +9.0% | 92.1% | -15.2% |
| >=$100k | 450 (391) | 9.8% | 7.6% | +2.18 pp | +20.6% | +9.5% | 94.9% | -15.9% |

## 7. Case Study: `itf-smiej1-makhlo1-2026-12-24` (EXCLUDED from aggregates)

- Score: 6-7(4-7), 6-3, 6-3 (Yassine Smiej defeated Nazim Makhlouf after dropping Set 1 TB)
- Trades: 452 · 1m Price Points: 256 · Approx Volume: $59243.56
- Pre-game Anchor: prices-history `0.215`, closing trade `0.2` (note: match started with Smiej as ~20% underdog, NOT 49.5%).
- First `<= 9¢`: `2026-12-24T15:31:48.000Z` at `p0=0.09` (elapsed 41.72m) · Maker 30s through-filled: `true` ($128.7294).
- First `<= 5¢`: `2026-12-24T16:25:43.000Z` at `p0=0.05` (elapsed 95.63m) · Maker 30s through-filled: `true` ($8.4337).
- Trough (implied via complement BUY): `p0=0.007732` at `2026-12-24T16:41:04.000Z` (`oi=1 BUY @ 0.992268`).
- Trough (direct `oi=0` print): `p0=0.020622` at `2026-12-24T16:41:22.000Z`.
- Outcome prices: `[0.9995,0.0005]` (Smiej winning).

## 8. Top 20 Real Comeback Winners

| Slug | Sport | Type | Pre-game p | First <=9¢ p | Min p | Est Rem | Vol ($) | Mult | M30 Fill | Split |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tur2-umr-bol-2026-10-14-umr` | soccer | moneyline | 70.0% | 1.5% | 0.1% | 0% | $15,644 | 65.54x | Y | discovery |
| `nba-dal-bkn-2026-12-16-total-241pt5` | nba | totals | 9.5% | 0.2% | 0.2% | 10% | $1,443 | 500x | N | discovery |
| `spl-ett-haz-2026-12-12-ett` | soccer | moneyline | 45.0% | 7.0% | 0.5% | 1% | $42,091 | 14.29x | Y | discovery |
| `sea-juv-mon-2026-12-14-mon` | soccer | moneyline | 11.0% | 9.0% | 0.5% | 99% | $204,393 | 11.11x | Y | discovery |
| `spl-ith-sha-2026-10-16-total-7pt5` | soccer | totals | 34.0% | 8.1% | 0.5% | 86% | $33,036 | 12.35x | Y | holdout |
| `cwbb-ndkst-templ-2026-12-21` | cbb/cwbb | moneyline | 52.0% | 8.0% | 0.6% | 76% | $12,180 | 12.5x | Y | holdout |
| `bkfr1-nan-sai-2026-12-12` | basketball-other | moneyline | 17.0% | 6.4% | 0.7% | 88% | $8,447 | 15.6x | Y | discovery |
| `cbb-lipsc-ekent-2026-12-13` | cbb/cwbb | moneyline | 50.0% | 4.5% | 0.8% | 0% | $39,232 | 22.31x | Y | discovery |
| `cwbb-gast-coast-2026-12-16` | cbb/cwbb | moneyline | 5.0% | 1.5% | 0.8% | 69% | $7,249 | 67.73x | Y | discovery |
| `uel-bou-plz-2026-12-10-plz` | soccer | moneyline | 13.0% | 8.0% | 1.0% | 94% | $287,632 | 12.5x | Y | discovery |
| `nba-nyk-cle-2026-12-21-total-201pt5` | nba | totals | 81.5% | 5.0% | 1.0% | 7% | $10,005 | 20x | N | holdout |
| `grc-kif-pk-2026-12-23-draw` | soccer | moneyline | 75.0% | 7.0% | 1.0% | 3% | $7,632 | 14.29x | Y | holdout |
| `itf-guidi1-candio1-2026-12-11` | tennis-itf | moneyline | 53.0% | 7.0% | 1.0% | 4% | $1,222 | 14.29x | N | discovery |
| `gre1-atr-aek-2026-10-17-aek` | soccer | moneyline | 51.5% | 1.0% | 1.0% | 0% | $1,812 | 100x | N | discovery |
| `cbb-utahst-geows-2026-12-21-total-144pt5` | cbb/cwbb | totals | 46.5% | 1.0% | 1.0% | 4% | $1,813 | 100x | N | holdout |
| `cs2-ww-young2-2026-12-23` | esports | moneyline | 42.0% | 9.0% | 1.0% | 80% | $136,376 | 11.11x | Y | holdout |
| `fl1-sbr-tro-2026-12-12-tro` | soccer | moneyline | 22.0% | 8.0% | 1.0% | 10% | $26,749 | 12.5x | Y | discovery |
| `tha1-ray-bgk-2026-12-19-ray` | soccer | moneyline | 11.0% | 1.0% | 1.0% | 16% | $16,824 | 100x | N | discovery |
| `gre1-oly-aek-2026-12-23-draw` | soccer | moneyline | 24.0% | 9.0% | 1.2% | 7% | $38,911 | 11.11x | Y | holdout |
| `cfb-txtech-mia-2026-12-19-total-66pt5` | football | totals | 39.0% | 1.4% | 1.2% | 0% | $4,503 | 71.43x | N | holdout |

## 9. Standing Pre-Placed Bids — Peak EV vs Entry Price (`1¢–20¢`, 100% PIT, 0 Fee)

> Strict trade-through (`p < bid`), fixed fill at `bid`, `0` maker fee, side started `>= max(12¢, bid+3¢)`, first-side-only per market, event-clustered `t`. **No build** until a leak-free PIT rule clears `t >= 3.2511` on Holdout and raises `P(exists) >= 0.5`.

### Entry Criteria & Optimal Bid Summary (Discovery-Selected Peak vs Frozen Holdout)

| Regime | Exact Market Entry Criteria | Peak Bid / Ladder | All `w/n` (Win%) | All ROI (`t`) | Avg PnL / $10 Fill (Opp) | Disc ROI | Hold ROI | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Soccer DRAW Early Collapse** | negRisk soccer draw, tok0 (Draw YES), PIT estRem >= 50%, pre-game >= bid+3¢ | **11¢** (or `8+10+12¢`: +24.4%) | 21/144 (14.6%) | +32.6% (1.21) | +$3.26 (+$1.01) | +11.3% | +77.9% | **UNDERPOWERED (NO-BUILD)** |
| **Heavy Pre-Game Favorite Early Collapse** | All binary sports, pre-game prob >= 65%, PIT estRem >= 50% | **12¢** (or `8+10+12¢`: +129.4%) | 9/35 (25.7%) | +114.3% (1.83) | +$11.43 (+$0.20) | +133.3% | +66.7% | **UNDERPOWERED (NO-BUILD)** |
| **Non-US Moneyline Early Panic** | moneyline, exclude US-major (NBA/CBB/NFL/NHL), PIT estRem >= 75%, pre-game >= bid+3¢ | **9¢** (or `8+10+12¢`: +24.1%) | 23/185 (12.4%) | +38.1% (1.41) | +$3.81 (+$0.37) | +35.9% | +44.9% | **UNDERPOWERED (NO-BUILD)** |

### PIT Time-Remaining Curve (Standing `9¢` Bid, Strict `< 9¢`, `0` Fee)

| Bucket | Clock Type | `w/n` | Win% | All ROI (`t`) | Disc ROI | Hold ROI |
| --- | --- | --- | --- | --- | --- | --- |
| 0-15m | PIT | 11/98 | 11.2% | +24.7% (0.7) | +40.8% | -17.7% |
| 15-30m | PIT | 18/165 | 10.9% | +21.2% (0.78) | +2.9% | +56.0% |
| 30-60m | PIT | 29/379 | 7.6% | -15.0% (-0.96) | -35.4% | +28.6% |
| 60-90m | PIT | 28/539 | 5.2% | -42.3% (-3.96) | -39.9% | -46.8% |
| 90-120m | PIT | 66/941 | 7.0% | -22.1% (-2.34) | -33.4% | -2.0% |
| >120m | PIT | 37/618 | 6.0% | -33.5% (-3.17) | -39.6% | -24.4% |
| estRem>=75% | PIT | 30/262 | 11.5% | +27.2% (1.24) | +24.8% | +32.3% |
| estRem 50-75% | PIT | 32/427 | 7.5% | -16.7% (-1.15) | -29.1% | +7.3% |
| estRem 25-50% | PIT | 35/643 | 5.4% | -39.5% (-3.95) | -49.0% | -22.4% |
| estRem <25% | PIT | 91/1397 | 6.5% | -27.6% (-3.72) | -33.8% | -17.3% |
| EX-POST close>=60m | EX-POST (LEAKY) | 137/1812 | 7.6% | -16.0% (-2.29) | -20.8% | -7.0% |
| EX-POST lastNonExt>=60m | EX-POST (LEAKY) | 68/349 | 19.5% | +116.5% (4.87) | +119.2% | +112.0% |

## 10. Three Quant Traps Exposed (Before Shipping Any Algo)

1. **Reactive post-touch adverse selection**: waiting 15–60s after `<= 9¢` loses `-24.3% to -40.6%` across fill modes (`-35.1%` M30 through1, `t = -5.25`).
2. **Lifetime volume look-ahead ("comeback-induced volume")**: winners attract `2.55×` more *post-drop* volume (`$21108.19` vs `$8271.61` losers median), while *pre-drop* volume is **lower** for winners (`$1780.81` vs `$1840.56`).
3. **`lastNonExtremeTradeTs` clock leak**: dead losers stop trading above 10¢ immediately, faking `+116.5%` ROI when true `closedSec - t0 >= 60m` is still `-16.0%`.

| Volume Filter (`9¢` Standing Bid, `rem >= 50%`) | `w/n` | Win% | All ROI (`t`) | Disc ROI | Hold ROI |
| --- | --- | --- | --- | --- | --- |
| [LEAKY] Lifetime vol >= $25k (rem>=50%) | 28/235 | 11.9% | +32.4% (1.37) | +43.4% | +11.1% |
| [PIT] Pre-t0 vol >= $25k (rem>=50%) | 6/86 | 7.0% | -22.5% (-0.73) | -16.1% | -32.7% |
| [PIT] Pre-t0 vol >= $10k (rem>=50%) | 16/143 | 11.2% | +24.3% (0.83) | +41.8% | -9.3% |
| [PIT] Pre-game vol >= $5k (rem>=50%) | 14/137 | 10.2% | +13.5% (0.47) | +20.8% | -1.2% |
| [PIT] Pre-game vol >= $1k (rem>=50%) | 27/303 | 8.9% | -1.0% (-0.05) | +0.5% | -3.9% |
| [LEAKY] Lifetime vol >= $25k (rem>=75%) | 19/94 | 20.2% | +124.6% (2.69) | +135.7% | +98.4% |
| [PIT] Pre-t0 vol >= $10k (rem>=75%) | 9/45 | 20.0% | +122.2% (1.82) | +108.3% | +156.4% |
| [PIT] Pre-t0 vol >= $5k (rem>=75%) | 14/78 | 17.9% | +99.4% (2.04) | +118.3% | +51.5% |
| [PIT] Pre-game vol >= $2k (rem>=75%) | 15/91 | 16.5% | +83.2% (1.91) | +82.2% | +85.2% |

## 11. 823-Market Pure Soccer Draw Census (`0` Gamma Calls, `0` HTTP 429s)

Census fetched `832` raw draw markets (`823` pure soccer + `9` non-soccer excluded: cricket/chess), `372/372` Stage B eligible fetched (`727` Data API requests, `0` 429s, `0` errors). Total soccer draws with cached Stage B trades: `542` (`325` overlapping base sample, **`217` strictly non-overlapping OOS draws**). Stage B was harvested with `stageBMinRem = 0.50` (`0` skipped OOS draws with PIT `estRem >= 0.5`), so widening below `50%` is deferred to Stage 1.

| Slice | `9¢` `w/n` (ROI, `t`) | `9¢` Holdout | `12¢` `w/n` (ROI, `t`) | `12¢` Holdout |
| --- | --- | --- | --- | --- |
| All Pure Soccer Draws · rem>=50% | 14/124 (+25.4%, 0.8) | +62.6% | 20/148 (+12.6%, 0.54) | +56.3% |
| All Pure Soccer Draws · rem>=75% | 5/49 (+13.4%, 0.28) | +23.5% | 10/62 (+34.4%, 0.88) | +25.0% |
| Non-Overlap OOS Draws · rem>=50% | 8/79 (+12.5%, 0.33) | +70.9% | 13/93 (+16.5%, 0.55) | +48.8% |
| Non-Overlap OOS Draws · rem>=75% | 3/33 (+1.0%, 0.02) | +70.9% | 7/38 (+53.5%, 1.01) | -24.2% |
| Base-Sample Draws · rem>=50% | 6/45 (+48.1%, 0.85) | +48.1% | 7/55 (+6.1%, 0.16) | +66.7% |
| Draws · EU-top-soccer · rem>=50% | 5/54 (+2.9%, 0.07) | -7.4% | 7/63 (-7.4%, -0.22) | +78.6% |
| Draws · Non-EU-top soccer · rem>=50% | 9/70 (+42.9%, 0.96) | +91.6% | 13/85 (+27.5%, 0.84) | +47.1% |
| Draws · pre-game >= 25% · rem>=50% | 6/54 (+23.5%, 0.49) | +48.1% | 10/78 (+6.8%, 0.22) | +51.5% |
| Draws · pre-game < 25% · rem>=50% | 8/70 (+27.0%, 0.63) | +70.9% | 10/70 (+19.1%, 0.54) | +60.3% |
| Draws · PIT pre-game vol >= $1k · rem>=50% | 4/32 (+38.9%, 0.59) | -100.0% | 7/45 (+29.6%, 0.65) | -35.9% |

## 12. Inverse Favorite-Fade Check (Buy `91¢–95¢` Favorite w/ Live Fee)

| Trigger | Taker `+0.5¢` + Fee (All) | Taker (Holdout) | Reactive Maker `<p0` (All) | Maker (Holdout) |
| --- | --- | --- | --- | --- |
| Fav `>= 91¢`, elap `>= 0%` | -0.3% (-0.36) | -2.2% | -4.7% (-5.79) | -6.0% |
| Fav `>= 91¢`, elap `>= 50%` | +0.1% (0.1) | -1.8% | -4.5% (-5.23) | -6.0% |
| Fav `>= 94¢`, elap `>= 0%` | -0.2% (-0.19) | -2.0% | -3.9% (-5.2) | -5.3% |
| Fav `>= 94¢`, elap `>= 50%` | -0.2% (-0.22) | -2.0% | -4.4% (-5.35) | -5.9% |
| Fav `>= 95¢`, elap `>= 50%` | -0.1% (-0.07) | -1.6% | -4.3% (-5.26) | -5.1% |

## 13. Back + Sandbox + Forward Validation Plan (Gate Before Building Any Algo)

1. **Stage 1 — Back Research (rate-limit safe `<= 5 rps`, two-stage cache)**: expand Soccer Draw (non-EU-top focus), Heavy-Fav `>= 65%` early collapses, and Non-US ML `rem >= 75%` to a 60-day historical window; target `>= 100` Heavy-Fav fills, `>= 1,000` Draw/Non-US fills, and verify L2 fill depth & queue place.
2. **Stage 2 — Selector Verification + Hosted Sandbox Replay**: unit-test an offline selector against cached snapshots (assert zero US-major, zero spreads, per-token `pregameProb`, PIT volume only, zero lifetime-volume leak), then run L2 queue-position replay on `poly-sandbox` via `scripts/quant/sandbox-backtest-run.ts` + `hosted-market-tape` (`REPLAY_CHOOSES_NEVER_JUDGES`).
3. **Stage 3 — Forward Paper Proof Gate**: **only if** Stages 1–2 pass `quant-proof-checklist` and raise `P(exists) >= 0.5` (`poly-strategy-index` Rule 2), build and deploy the standing `8–12¢` ladder prototype on preview paper (`>= 100` settled events) before any live capital.
