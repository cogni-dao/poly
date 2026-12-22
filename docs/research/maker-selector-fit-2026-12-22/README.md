# Maker selector fit on entry-time facts (task.1791071222, pre-registration 5)

Pre-registered on [task.1791071222](https://poly.cognidao.org/work/items/task.1791071222) (rev 12) before any data was pulled. Run once (rev 13); no refit after TEST.

**Question:** can facts known when the maker enters a market select markets whose net is higher, out of sample?

## Data

| item | value |
|---|---|
| Fills | 2,021 BUY fills of the production maker wallet `0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296`, Data API `/v2/activity`, from 2026-12-05 |
| Market facts | Gamma `/markets`, 560 markets |
| Pulled | 2026-12-22 ~01:47Z |
| Analysed | 551 resolved markets with first fill 12-05 to 12-21 |
| Split | FIT 342 (first fill before 12-17); TEST 209 |

## Method

Each unit is one market.

**Target:** net in USDC = settlement payout − cost. Maker fees are 0.

**Features**, all known at the first fill:
- league, from the slug prefix
- market type, from Gamma `sportsMarketType`
- entry offset from game start: <0, 0–30, 30–60 and ≥60 min
- first-fill price: <0.30, 0.30–0.70 and >0.70
- UTC hour: 0–6, 6–12, 12–18 and 18–24

**Rule, set on FIT only:** drop a level with n ≥ 15, mean < 0 and t ≤ −1.0. Keep a market unless any of its levels is dropped.

**Pass, on TEST:** kept mean ≥ 0, and kept − dropped > 0 with Welch t ≥ 2.0.

**Futility:** the result is "n too small" when dropped n < 20 or kept n < 30.

## Result: n too small, no pass

| | n | mean USDC | total USDC |
|---|---|---|---|
| TEST all | 209 | −0.251 | −52.55 |
| TEST kept | 10 | +1.405 (t 0.86) | +14.05 |
| TEST dropped | 199 | −0.335 | −66.60 |

The FIT rule dropped five levels:
- totals: n 70, −0.69, t −1.98
- entry 0–30 min: n 124, −0.46
- first price 0.30–0.70: n 202, −0.39
- first price >0.70: n 84, −0.28
- UTC 06–12: n 41, −0.72

Each fact leans negative, so the union rule drops 95% of markets. Kept − dropped is +1.74 USDC with Welch t 1.05. There is no out-of-sample selector signal at this n.

## Run

From this directory: `python3 scripts/fit.py`. It reuses `pnl.py` from `../maker-market-type-2026-12-19/scripts`. `prod.json` and `prod_mk.json` come from that directory's `pull.py` (wallet, start 2026-12-05) and `gamma.py`. Raw pulls are not committed. `results.txt` is the one run.

## Pre-registration 6: score trained on RN1, tested on our markets — FAIL

Pre-registered on the item (rev 17) before RN1 was pulled. Data:
- RN1 (`0x2005d16a84ceefa912d4e380cd32e7ff827875ea`): 104,642 fills, 16,814 resolved markets from 12-05 to 12-21. FIT 11,351, TEST 5,463.
- Ours: the same 551 markets as pre-registration 5.

Method:
- **Score:** the sum of the six fact effects. Each effect is a level's mean ROI on RN1 FIT minus the RN1 base, shrunk by n/(n+200), and set to 0 below n 50. The sixth fact is sibling markets of the same event entered before.
- **Threshold:** the median score of our FIT markets.

| our TEST | n | mean USDC | total USDC |
|---|---|---|---|
| all | 209 | −0.251 | −52.55 |
| kept | 116 | −0.179 | −20.72 |
| dropped | 93 | −0.342 | −31.83 |

Kept minus dropped is +0.164 USDC per market, Welch t 0.26. The kept mean is below 0, so the result is FAIL.
Out of time on RN1 TEST, the score points the wrong way: kept ROI −0.050 against dropped −0.010, t −0.32.

The per-market mean ROI is outlier-driven. For example, the effect for `bol1` is +3.3 ROI on n 103, driven by cheap longshot buys. A cost-weighted target would be the next pre-registration, not a refit of this one.

Run: `python3 scripts/pull_rn1.py`, then `gamma.py rn1.json rn1_mk.json`, then `python3 scripts/fit2.py rn1.json rn1_mk.json prod.json prod_mk.json`. Output: `results-rn1.txt`.
