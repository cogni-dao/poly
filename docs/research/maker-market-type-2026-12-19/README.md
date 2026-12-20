# Maker market selection by market type (task.1791071172)

Descriptive read, not pre-registered. Question: which markets should Poly's two-sided maker (`poly.market-maker.two-sided`) select, and is high in-play volatility (for example table tennis) good for it?

## Sources (pulled 2026-12-19 ~21:00–21:30Z)

| file | source | scope |
|---|---|---|
| `poly-prod-results.txt` | Data API `/v2/activity` for the production maker wallet `0x41a7…f296` plus Gamma final `outcomePrices` | 1,332 BUY fills on 330 resolved markets, 2026-12-05 → 12-19 |
| `rn1-week-results.txt` | Data API `/v2/activity` for RN1 `0x2005…75ea` (32 six-hour chunks) plus Gamma | 49,236 fills; 7,459 resolved markets whose game started ≥ 12 h after the window start |
| `replay-results.txt` | Data API `/v2/trades` taker tapes (CLOB `prices-history` returns 410) | 1,677 markets: Poly's traded markets, ≤ 12 per league × type with lifetime volume ≥ $5k, 150 table-tennis matches |

Net = settlement value − cost, per condition, and ROI = net / cost. Replay: post-only BUY on both legs at `floor(fair − 2c)`, where fair is the median of the last 5 prints. A fill counts only when a print trades strictly through the bid. Inventory is capped at 5 unmatched and 25 per leg, with a 30 s cooldown per leg, for 90 min from the scheduled start. The replay is biased adverse in absolute terms, so read it as relative only.

## Findings

| source | moneyline | spreads | totals |
|---|---|---|---|
| Poly prod | +0.8% | −9.4% | −5.3% |
| RN1 week | −0.6% (t +0.2) | −6.4% (t −2.8) | −2.2% (t −5.0) |
| RN1 90 d (PR #460 README) | net + | net + | soccer, NBA fail net |
| replay | −11.2% | −12.1% | −15.5% |

- Markets where only one leg filled carry the losses: Poly prod one-sided −11.3% vs two-sided +0.2%.
- Totals trail moneylines in every source. Spreads trail in two of four.
- Table tennis (Setka, Gamma tag 103767, 2,000 markets that week): median 1 taker trade in the first 90 min of play. Sweeps of 250–1,765 shares follow score changes. The replay filled 54 times on 129 matches, with 1 match filled on both legs, at −96%. Only 2 of 500 open books reach the $3k liquidity floor.
- Not acted on: later entry looks worse in all three sources but is not monotone, and a volume floor helps in the replay but not in production.

## Run

Run from `scripts/`: `pull.py <wallet> 14 prod.json`, `gamma.py prod.json prod_mk.json`, `pnl.py prod.json prod_mk.json prod_pm.json`, `universe.py <lo> <hi> uni.json`, `tapes.py all_mk.json ids.txt`, `evalsel.py`, `pull_rn1.py`, `gamma2.py rn1.json rn1_mk.json`, `rn1cells.py`. Raw pulls are not committed.
