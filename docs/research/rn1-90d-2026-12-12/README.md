# RN1 pair economics by market type x league, 90 days (task.1791071077)

Pre-registered rerun of hypothesis H2 in the hub atom `rn1-edge-decomposition`: does RN1 (`0x2005d16a84ceefa912d4e380cd32e7ff827875ea`) earn on matched pairs, and in which market types and leagues?
The pre-registration is the outcome of work item task.1791071077 at revision 4 (2026-12-12 05:38Z). It was written before any 90-day data was pulled. The pull started at 05:40Z.

## Data

| source | what | how |
|---|---|---|
| `/v2/activity?type=TRADE` | 826,092 rows, every RN1 fill (maker and taker), 2026-09-11 to 2026-12-12 05:47Z | `scripts/pull_activity.py`, ten 10-day chunks with `start`/`end`, each walked by `next_cursor` to `has_more=false`, 500 rows a page, 1,659 pages |
| `/v2/user-pnl` | daily P&L series, frozen as `data/user-pnl-all-1d.json` | completeness check: per chunk, activity rows / `trade_count` delta = 0.997 to 1.005 |
| Gamma `/markets` | `sportsMarketType`, event slug, `outcomes`, final `outcomePrices`, `closed`, `clobTokenIds` for 96,340 of 96,341 conditions | `scripts/pull_gamma.py`, 50 ids a call, `closed=true` first |
| Gamma `/sports` | league code to sport tags, frozen as `data/gamma-sports.json` | league map |
| `/v2/trades` | RN1 taker fills, 2026-12-04 to 12-11 | `scripts/pull_trades_week.py`, taker-share check |

Raw pulls (activity 86 MB, Gamma 21 MB) are not committed. `manifest.json` pins their sha256, every page cursor, row count and time bounds. `out/results-markets.csv.gz` holds every kept market with every number the tables use.

## Method (as pre-registered)

- Window: fills in [2026-09-13 00:00Z, 2026-12-12 00:00Z).
- Per condition and outcome: S = sum of BUY size, C = sum of `usdc_size` (taker fees included), VWAP = C / S.
- Pairs m = min(S_A, S_B). Pair cost = VWAP_A + VWAP_B. Pair P&L = m x (1 - pair cost).
- Unmatched = the heavy leg's extra shares. Unmatched P&L = (S_H - m) x (payout_H - VWAP_H). Net = pair P&L + unmatched P&L.
- Settlement: Gamma final `outcomePrices` of a closed market (0, 0.5 or 1). Never a mark.
- Inclusion: two outcomes, resolved, first in-window fill at least 24 h after the window start, no fill before the window start or at or after its end, no SELL.
- Market type from `sportsMarketType`: `moneyline`; contains `spread`/`handicap`; contains `total`; else other. League: longest Gamma `/sports` code prefixing the event slug; nba, cs2, nhl by code; tennis by tag 864; soccer by tag 100350.
- Edge = 100 x sum pair P&L / sum pairs (cents per pair, pair-weighted). t_pair = mean / se of per-market edge, two-sided markets. t_net = mean / se of per-market net / cost, all markets.
- PASS: two-sided n >= 100, edge >= +1.0 c, t_pair >= 2, net P&L > 0 with one-sided markets. STRONG adds pair cost <= 0.985 and t_pair >= 3.

Run: `python3 -I scripts/reduce.py --activity raw/activity-trade.jsonl.gz --gamma raw/gamma-markets.jsonl.gz --sports data/gamma-sports.json --out-json out/results.json --out-md out/results.md`, then `python3 -I scripts/robustness.py out/results-markets.csv.gz out/robustness.md` and `python3 -I scripts/spot_check_redeem.py out/results-markets.csv.gz out/spot-check-redeem.md`.

## Deviations from the pre-registration

1. The pull walked ten 10-day chunks in parallel with the `start`/`end` query params, not one cursor walk from the newest row. The serial walk ran at 2 s a page. Same endpoint, same filter; chunks overlap by 1 s and rows dedupe.
2. A condition with any fill before the window start is excluded, in addition to the 24 h guard. Both guard against truncated campaigns.
3. `out/robustness.md` is not pre-registered: event-clustered t and the edge per 30-day third. These are two more trials.
4. `out/spot-check-redeem.md` is not pre-registered: on 8 random two-sided markets (2 each in NBA moneyline, soccer moneyline, NBA total, tennis moneyline), the payout from Gamma's final prices equals RN1's REDEEM cash to the cent, and the fill counts equal the per-condition `/v2/activity` read.
5. The tables report 30 cells: 24 type x league cells, 4 pooled types, and the league and all-sports pools. The pre-registration counted 24 + 4.
6. The pre-registration text says 05:40Z; revision 4 is stamped 05:38:01Z. The pull started at 05:40:32Z.

## Results

Kept 91,577 of 96,341 conditions: 40,749 two-sided and 50,828 one-sided. Excluded: 2,812 with no in-window fill, 1,941 by the start guard, 6 by the end guard, 5 unresolved. No SELL rows. Token ids matched Gamma `clobTokenIds` on every kept market.

| cell | two-sided n | pair cost | edge c/pair | t_pair | pair P&L | unmatched P&L | net P&L | verdict |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| all sports | 40,749 | 0.9790 | +2.10 | 32.3 | +2,374,092 | -1,393,448 | +980,644 | STRONG |
| soccer, all types | 22,153 | 0.9475 | +5.25 | 34.1 | +1,909,677 | -1,470,480 | +439,197 | STRONG |
| soccer moneyline | 7,747 | 0.9357 | +6.43 | 26.2 | +1,502,485 | -1,138,551 | +363,934 | STRONG |
| soccer spread | 667 | 0.9480 | +5.20 | 5.0 | +27,847 | +168,915 | +196,761 | STRONG |
| soccer total | 10,817 | 0.9703 | +2.97 | 20.8 | +339,233 | -493,330 | -154,097 | fail (net) |
| CS2 moneyline | 453 | 0.9630 | +3.70 | 2.0 | +302,649 | -278,259 | +24,389 | PASS |
| NBA moneyline | 226 | 1.0064 | -0.64 | -0.7 | -13,166 | +43,035 | +29,869 | fail |
| NBA spread | 3,086 | 0.9962 | +0.38 | 4.2 | +3,758 | +19,208 | +22,966 | fail |
| NBA total | 2,979 | 0.9837 | +1.63 | 9.9 | +13,683 | -39,144 | -25,462 | fail (net) |
| tennis moneyline | 4,533 | 1.0142 | -1.42 | 1.7 | -463,599 | +707,871 | +244,273 | fail |

All 30 cells: `out/results.md`. USD, before rebates and rewards.

- STRONG uses t_pair. On the checklist's significance row (t >= 3 on per-market net return), no cell passes. t_net is -2.3 for all sports and -3.2 for soccer moneyline. The cause is the 50,828 one-sided markets (55% of kept): they lost 280K at a -8.5% mean return (t -3.0). On two-sided markets only (not pre-registered), t_net is +6.0 for all sports, +2.5 for soccer moneyline and +3.0 for soccer spread.
- t_pair weights each market equally; the edge is pair-weighted. So tennis moneyline shows t_pair +1.7 against a -1.42 c edge.
- NBA moneyline per game (226 games): mean pair cost 1.004, sd 8.1 c, 34% at or under 0.985. A 1.5 c edge needs about 117 games for t = 2 and 263 for t = 3.

- Pre-registration vs result: pooled edge >= +1 c held (+2.10 c). NBA moneyline near 0 held (-0.64 c, t -0.7, 226 games). "NBA total or spread passes" failed: NBA total pairs earn +1.63 c, but its unmatched legs lose more, so the cell nets -25K.
- Decision rule: every NBA market type fails, so the rule drops NBA moneyline, spread and total from the canary.
- Robustness (not pre-registered): soccer moneyline holds in each 30-day third (6.6, 4.8, 9.2 c) with event-clustered t 19.8. NBA moneyline is negative in both thirds with NBA games (-1.75, -0.33 c). CS2 moneyline's event-clustered t is 2.0, at the bar, with 30 cells tested.
- Cross-checks: net +0.98M against `user-pnl` `position_pnl` +1.08M over the same 90 days; cash minus gross (taker fees) 438K against `fees_paid` 454K. Over the window, maker rebates were +415K, taker rebates +222K and rewards +131K.
- Taker share, 2026-12-04 to 12-11: `/v2/trades` 3,332 rows (1.02M USD) against `/v2/activity` 44,118 TRADE rows (9.65M USD), 7.6% by count and 10.6% by dollars.

## Limits

- Rows are not reconciled to chain logs. The `trade_count` check agrees within 0.5% per chunk.
- Settlement is Gamma's final price. RN1's REDEEM cash agrees on 8 sampled markets; the other markets are not checked against REDEEM rows.
- Pairing averages each leg over the whole campaign; it is not FIFO and not a simultaneous quote.
- No row carries a maker or taker flag, so the edge is not split by role. Game phase is not split.
- Markets in one event are correlated. The pre-registered t treats them as independent; the event-clustered t in `out/robustness.md` does not.
- 30 cells were tested at t >= 2; about one false pass is expected by chance.
