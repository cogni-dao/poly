# spike.5007 — pre-registered 1-day Liquidity Rewards read (registered 2026-12-19, before collection)

Supersedes the 2026-12-17 protocol, whose frozen baseline files (`.context/tmp/rewards-takeover/*`) were lost
before the holdout was read; that window is void and is not read.

## Hypothesis and edge source
Edge source: venue program income (Polymarket Liquidity Rewards, `polymarket-liquidity-rewards-mm`).
H1: a post-only two-sided quoter on non-sports reward markets, chosen ex ante from point-in-time data,
earns modeled rewards that exceed its fill losses (adverse markout + inventory marks through headline jumps)
over one 24 h window. H0: mean net per market-day <= 0.

## Data (public Polymarket only; no orders, no funded account)
- T0 = start of collection job. Window = [T0, T0 + 24 h).
- Universe U at T0: full paginated `GET clob /sampling-markets`; keep active, not closed, accepting orders,
  two tokens, summed `rewards_daily_rate` > 0, `max_spread` >= 1c, `min_size` > 0, no sports/esports tag
  (regex in `collect.mjs`), and `end_date_iso` unknown or >= T0 + 36 h.
- T0 books for every U market (YES token; books are mirrored, verified 2026-12-19).
- Stratum A (primary, 120): top ex-ante score = modeled reward/day per $ capital at T0, primary arm, conservative
  competitor Q. Stratum B (80): uniform sample of U \ A ordered by sha256(conditionId + T0 ISO).
- During the window: both-strata YES books every 60 s (`POST /books`), reward config refreshed hourly
  (sampling-markets), taker prints from Data API `/v2/trades?condition=` per collection part. Missing snapshots
  are never forward-filled: no quote, no reward, no fill for that minute.

## Simulated quoter (frozen in `analyze.mjs`)
- Size S = max(rewards `min_size`, 100) shares per side; capital = S x (bid + 1 - ask) at first quote.
- Each minute: adjusted mid = mid of best bid/ask levels with size >= min_size (fallback: raw best).
  Bid = floor_tick(mid - f*v), ask = ceil_tick(mid + f*v), clamped post-only. Arms f in {0.5 (primary), 0.25, 0.75}:
  three trials, all reported.
- Reward/minute = point-in-time rate/1440 x ourQmin / (ourQmin + othersQ), score ((v-s)/v)^2, c = 3 two-sided rule
  inside [0.10, 0.90], min-side outside. othersQ conservative = (Q1+Q2)/2 (upper bound on competitors' summed Qmin,
  primary); optimistic = aggregate Qmin (reported only). No quoting when rate = 0, closed or not accepting.
- Fills: a later print strictly through our limit within that minute fills min(remaining, print size). Inventory cap
  |net YES| <= 2S stops the side that would grow it. Maker fee 0; rebates excluded.
- Markout: 5-min adjusted-mid markout per fill. Inventory marked to the window's last adjusted mid
  (headline-jump term). Jumps: adjacent-minute |d mid| >= 3c.
- Net per market-day = conservative reward + end mark. Covered market = >= 80% of window minutes with a book.

## Pass rule (primary arm, stratum A)
covered >= 100 AND mean net per $100-market-day > 0 AND t >= 3 AND both neighbour arms mean > 0.
Pass is a first look (proof level 1): one day, marked not settled, modeled not earned reward share. It cannot
meet quant-proof-checklist resolved-market, deflated-Sharpe or PBO gates.

## Row 7 re-score rule (poly-strategy-index)
weekly $ at 1k = 7 x net/day of the first 10 covered stratum-A markets in ex-ante order x 1000 / their capital.
P(exists): pass -> 0.6; mean > 0 but t < 3 -> 0.4; mean <= 0 -> 0.15 (modeled share is unverified by any
earned payout, so no reading justifies keeping 0.9). Agent-days 3 (story.5036 runtime reuse, atom estimate 2-4).
score = P x weekly $ / agent-days.

## Named biases (stated before the data)
- Fill rule uses the real tape, which was printed against a book without our quotes. In wide books our tighter
  quotes would attract takers absent from the tape, so fills and adverse selection are likely undercounted.
  Sensitivity (not a trial): touch fills (print at or through our limit), primary arm, stratum A.
- Modeled reward share assumes Polymarket pays the documented formula on our Qmin; no payout is observed.
  A funded post-only canary is the only check of earned share.

## Collection and read
GitHub Actions workflow `spike-5007-rewards-tape` on branch `research/spike-5007-rewards-tape` (cogni-dao/poly),
six chained jobs, artifacts `tape-select`, `tape-p1..p6`. After T0 + 24 h: download all artifacts into one directory and
run `node analyze.mjs <dir> --json result.json` once. Files here are frozen at the registration commit; any later
change is a new trial and is reported.
