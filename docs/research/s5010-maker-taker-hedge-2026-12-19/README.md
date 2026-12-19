# spike.5010 — should the two-sided maker ever pay the taker fee?

Decision basis (Derek, 2026-12-19): published top MM research, RN1's own fills and `quant-mm-research-canon`. Poly's own-fill replay below is context only.

## RN1 week (pre-registered in spike.5010 revision of 2026-12-20 ~00:10Z)

- RN1 `0x2005…75ea`, [2026-12-12 00:00Z, 12-19 00:00Z): 40,628 BUY fills from `/v2/activity` on 6,199 resolved markets; 5,709 taker fills labelled from `/v2/trades?user=` (all matched on tx, token, size). Fee `fd` 0.05 on 40/40 sampled markets.
- Run from an empty dir: `pull_rn1_week.py`, `gamma_rn1.py`, `rn1_taker.py` → `rn1/rn1_results.txt`.
- Literature: `literature-notes.txt` (sources opened and verified 2026-12-20).

## Poly own-fill replay (context only)


Pre-registered in spike.5010 `outcome` on 2026-12-19 ~23:45Z, before outcomes were read.

## Sources (pulled 2026-12-19 ~23:50Z, all real venue data)

- Own fills: Data API `/v2/activity`, production maker wallet `0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296` (billing `2aa53f4c`), last 7 days: 1,229 BUY fills, 0 SELL, 2026-12-13 08:33Z → 12-19 23:31Z. 1,185 fills on 204 resolved markets (141 events) enter the replay.
- Settlement: Gamma `outcomePrices` on closed markets.
- Fee: CLOB `/clob-markets/{cid}` `fd` = `{r: 0.05, e: 1, to: true}` on all 204 markets.
- Opposite-leg ask: Data API `/v2/trades?taker_only=true` per market, own prints excluded (none of our fills appear as taker: 0 taker prints). Taker BUY on the other leg at y gives ask y; taker SELL on our leg at x gives ask 1 − x.

## Method

FIFO per market splits fills into opening shares (add unmatched) and closing shares (pair them). WAIT = actual. TAKE(W): an opening share not closed within W s is hedged by buying the other leg at the first revealed ask at or after t + max(W, 5 s) (else the last within 120 s before; else 1 − p + 1¢), plus fee `r·a·(1 − a)`; later closing fills are dropped. `opt` = ask exactly 1 − p (zero spread, zero drift): the best case for the taker. CIs: 2,000 event-clustered bootstrap resamples. Halves split at the window midpoint. Six trials, all reported.

## Run

From an empty data dir: `pull.py 0x41a7…f296 7 fills.json`, `gamma.py fills.json mk.json`, `pnl.py fills.json mk.json pm.json`, `fees_tapes.py`, `s5010.py`. Raw pulls are not committed.

Robustness, not pre-registered: `s5010_robust.py` → `robustness-results.txt` (hedge every fill; post-fill asks only).
