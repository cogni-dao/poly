# Maker confidence: return per market, its spread, and where the loss accrues (task.1791071184)

Descriptive reads, not pre-registered. Questions: what does RN1 really earn per dollar and per day; how noisy is one maker market; how many markets make a result trustworthy; and does a short markout remove settlement luck?

## Sources (pulled 2026-12-20 00:29–01:20Z)

| read | source | scope |
|---|---|---|
| RN1 windows | Data API `/v2/user-pnl?interval=all&fidelity=1d`, wallet `0x2005…75ea` | 14, 30, 90, 180 days to 2026-12-20; Polymarket's own `economic_pnl` and `position_pnl` |
| RN1 per market | `/v2/activity?type=TRADE` in 6-hour chunks plus Gamma final `outcomePrices` (`scripts/pullw.py`) | 83,263 fills, 13,319 conditions, 2026-12-06 00:29Z to 12-20 00:29Z |
| Poly per market | same, production maker wallet `0x41a7…f296` | 1,370 fills, 328 conditions, same window |
| Markout horizons | `/v2/trades` taker tapes and `all_mk.json` pulled for task.1791071179 by `../maker-market-type-2026-12-19/scripts/{gamma2,tapes}.py` | 2,267 tapes, 2026-12-05..19; 1,532 decisive markets |

Raw pulls are not committed.

## Method

- Per market (`scripts/permarket.py`): net = settlement value − BUY cost; ROI = net / cost. Kept: binary, decisive or 50-50, game start ≥ 12 h after window start. Dollar-weighted ROI; per-market sd; event-cluster bootstrap of 100 and 1,000 markets.
- Windows (`scripts/rn1windows.py`): deltas of the cumulative series; per-dollar = delta / `volume_usdc` delta.
- Horizons (`scripts/horizons.py`): every taker print is a resting maker BUY (taker SELL i at p is a maker BUY of i at p; taker BUY i at p is a maker BUY of 1−i at 1−p), 0–75 min after start, price 0.20–0.80, 5-share cap, ≥ 5 prints. Markout at h = last implied price h seconds later minus the price paid; per-market return weighted equally; event-cluster 95% CI.
- Table model (`scripts/rows.py`): expected = P·r + (1−P)·r_fail; sure at N = Φ(r√N/σ); markets to 95% sure = (1.645σ/r)².

## Findings

- RN1 economic P&L per dollar of volume: +1.17% over 180 days (27.8K USD a day on 2.38M USD a day), +0.62% over 90 days, −0.78% over 30 days, −0.30% over 14 days. Position P&L alone, which a small maker without the rebate tier keeps: +0.76%, +0.23%, −1.13%, −0.66%. Payments were 63% of the 90-day economic P&L.
- RN1 enters about 950 markets a day at about 1,000 USD of volume each. Its 90-day daily economic t is 1.90 (40 of 90 losing days); its 180-day t is 4.85.
- One market's return swings about 40% of its capital on Poly's wallet (30% two-sided, 85% one-sided) and 76–120% on RN1's.
- A short markout is precise but optimistic. Per-market mean falls from −0.09% at 1 minute (sd 2.1%) to −1.11% at 1 hour and −2.66% at settlement (sd 38.5%). Both event halves agree. Most of the print-maker's loss accrues 30 minutes to 2 hours after the fill, so a markout cannot replace settled net for proof.

## Limits

- The horizon study models a maker at every print, not Poly's planner; queue position is unmodelled.
- One binary outcome per market; markets in one event correlate (cluster bootstrap used).
- Windows are descriptive and chosen after the fact; RN1's recent 30 days are negative.
