# spike.5009 late-settle calibration, frozen 2026-12-11

Frozen evidence for spike.5009 (pre-registered 2026-12-10, POL-146). An earlier partial Gamma discovery checkpoint was published separately at commit 51133cc971cb578c678c2c36b81a12a3e22f9478 (branch poly-murmur/pol-146-late-settle); this bundle supersedes it.
Contents: this README (the run's RESULTS.md, verbatim below the rule; renamed because the repo tracks only README.md Markdown), `MANIFEST.sha256.tsv`, and `scripts/`.
Raw responses (`raw/`, about 180 MB gzipped, 10,867 files) are not committed. They are reproducible from the scripts, and `MANIFEST.sha256.tsv` pins the SHA256 of every original response body and its .gz (manifest sha256 451003bf8f986562f153cdb0d2462b1a293eac33a4e8c2d6975552a159bc2470).
A re-collection is a new snapshot: Gamma keyset pages shift as markets close, so compare per-condition bodies, not page files.

Run (from this directory, RAW=raw, OUT=.): `python3 -I scripts/collect_gamma.py raw 2026-12-01` → `python3 -I scripts/build_universe.py raw .` (needs `raw/gamma_sports.json` from Gamma `/sports`) → `python3 -I scripts/collect_trades.py raw jobs.json 8` → `python3 -I scripts/manifest.py raw` → `python3 -I scripts/analyze.py .` → `python3 -I scripts/replay.py .` → `python3 -I scripts/render.py .`.

---

# Late-settle calibration — spike.5009 (story.5038)

Date: 2026-12-10/11 UTC · Author: research subagent · Read: spike.5009 pre-registration, quant-proof-checklist, polymarket-edge-canon
Edge source (canon): #4 bias harvest / settlement carry; post-final it is a **maker** game (see taker-BUY column).

## Plain answer

**Enter at 90%, 95% or 99%: which pays, when, and how often does it lose?**

- **Before the final whistle, the price is roughly the true chance.** In the last hour before Gamma's finish stamp, a 90–95% token (avg price 0.916) wins 93–95% of the time and loses 5–7% (about 1 in 15). A 95–97% token loses 2–4%. A 97–99% token loses about 2%. A 99–99.5% token loses about 0.2–1.1%. Edges there swing between −3.2¢ and +6.1¢ per share by cell and window. This is a probability bet, not carry.
- **After the final whistle, nothing lost.** 2,646 winning tokens in 2,646 finished markets were bought post-final at ≥0.90 across all three windows. Zero resolved to 0 (95% upper bound on the loss rate ≈ 0.11%, rule of three).
- **But after the whistle, almost everything trades at 0.999.** That pays 0.1¢ per share (+0.10% per ~1 h of locked capital). Only about 1 in 10 finished markets also prints at 0.99–0.995, and those prints pay about +0.95% net.
- **Those post-final prints are sellers hitting resting bids.** Only 0–3% of post-final first prints were taker BUYs. To earn the carry, you must already be the resting bid. A taker usually finds nothing to buy below 0.999.
- **The 0.99 prints come fast.** The median first qualifying print is 25 seconds after Gamma's finish stamp. Poly's 30-second poll would miss most of them unless it rests a bid in advance.

**Go / no-go per band** (taker = pays fee 0.05·p·(1−p); maker = fee 0):

| band | pre-final (last 60 min) | post-final (Δ>0) |
|---|---|---|
| [.90,.95) | NO-GO: loses 4.7–7.0%; +0.2¢ to +6.1¢, unstable by cell (a probability bet) | n/a: almost no post-final prints (14 tokens in 3 windows) |
| [.95,.97) | NO-GO: loses 1.9–4.0%; −2.6¢ to +3.5¢ | n/a: 10 tokens |
| [.97,.99) | NO-GO: loses 1.8–2.3%; −3.2¢ to +2.1¢ | n/a: 29 tokens |
| [.99,.995) | NO-GO: loses 0.24–1.1%; −1.2¢ to +0.9¢ | **INCONCLUSIVE→candidate for a maker paper test**: 0/257 losses, +0.9¢/share, +0.9–1.3% per locked hour; maker-only, ~$14–42k/day of prints |
| [.995,.999) | NO-GO: losses (0.4–0.6%) wipe the 0.2–0.3¢ carry; −1.5¢ to +0.3¢ | marginal: +0.2¢/share, 0/76 losses, mostly taker-BUY entries |
| [.999,1) | carry 0.1¢, 0 losses (finish stamp likely lags the real end) | **thin GO as maker**: +0.10¢/share, 0/2,606 losses, ~$1.0–1.7M/day prints; break-even loss rate 0.1% is not excluded by the data |

**Strongest band×time cell:** [0.99,0.995) × (0,+5 min] after the finish.
Discovery: n=117 tokens / 117 markets, 0 losses, y=1.000 [0.968,1.000], p̄=0.9901, +0.94¢/share taker (+0.99¢ maker), ROI +0.95%, median lock 0.75 h, +1.27%/locked h, $13.7k/day prints, 3% taker-BUY.
**Holdout (Dec 8–9):** n=72, 0 losses, y=1.000 [0.949,1.000], p̄=0.9901, +0.94¢/share, ROI +0.95%, lock 0.88 h, +1.08%/h, $30.6k/day prints, 0% taker-BUY.
Fresh Dec 10 (post-registration, extra): n=27, 0 losses, +0.91¢, ROI +0.92%, 0% taker-BUY.

## Pre-registered primary spec — official-final window, Δ>0, band [0.95, 0.995]

First qualifying print per token after Gamma `finishedTimestamp`, both tokens eligible.

| window | n tokens (markets) | losses | y [95% CI] | p̄ | edge/share taker (maker) | ROI taker | median lock h | taker-BUY entries | per-market t |
|---|---|---|---|---|---|---|---|---|---|
| discovery Dec 3–7 | 152 (152) | 0 | 1.000 [0.975, 1.000] | 0.9881 | +1.13¢ (+1.19¢) | +1.15% | 0.80 | 15% | 17.4* |
| **holdout Dec 8–9** | **84 (84)** | **0** | **1.000 [0.956, 1.000]** | **0.9898** | **+0.97¢ (+1.02¢)** | **+0.98%** | **0.88** | **1%** | 25.3* |
| holdout, prereg sports (NBA/CS2/ATP/WTA/NFL) | 29 (29) | 0 | 1.000 [0.883, 1.000] | 0.9901 | +0.94¢ | +0.95% | 0.81 | 0% | — |
| fresh Dec 10 (extra, not pre-registered) | 32 (32) | 0 | 1.000 [0.893, 1.000] | 0.9906 | +0.89¢ | +0.90% | 0.91 | 0% | — |

*t is meaningless here: with zero losses the returns have almost no variance. The real risk is a rare loss, and 0/236 (discovery+holdout) only bounds the loss rate below ~1.6%. The break-even loss rate at p=0.99 is ~1%, so **the data cannot yet exclude a loss rate that erases the carry.** Sport mix: tennis dominates (ITF 125, ATP 72 of 268). CS2 has no finishedTimestamp, so it never enters the primary spec.

**Capacity replay** (primary spec, volume-constrained upper bound; 10% of starting capital per market and per event, locked until closedTime, every qualifying print assumed ours):

| window | $100 | $1,000 | $10,000 | qualifying print $/day | markets |
|---|---|---|---|---|---|
| discovery | +$3.14/day | +$23.85/day | +$116.57/day | $26,931 | 152 |
| holdout | +$3.65/day | +$32.17/day | +$172.93/day | $61,412 | 84 |
| fresh Dec 10 | +$2.70/day | +$23.60/day | +$117.58/day | $27,353 | 32 |

These are not capturable USD/day: they assume we were first in the bid queue on every print.

**Pass rule verdict (pre-registration): INCONCLUSIVE.** Net holdout P&L is positive and has no observed loss. It fails these gates: (1) 84 < 100 independent out-of-sample markets (116 with the unregistered Dec 10 day); (2) no executable-fill proof, because 99% of holdout entries were maker fills and our queue position is unknown; (3) deflated Sharpe and PBO cannot be estimated with zero variance; (4) settlement time is Gamma closedTime, not the on-chain payout time; (5) "final" is Gamma's finishedTimestamp, not an independently timestamped result. Falsifier status: not falsified. Post-result volume exists, returns are positive and losses are zero. Timing, fee-at-fill and depth coverage are still missing.

**Next proof that would flip it to GO:** a paper maker that rests bids at 0.99–0.998 on winners, armed by a finish feed (sub-second, not a 30-s poll). Score it on ≥100 fresh markets. Count fills we actually got, not prints.

## Coverage

| | discovery [Dec 3, Dec 8) | holdout [Dec 8, Dec 10) | fresh [Dec 10, Dec 11) |
|---|---|---|---|
| moneyline markets in window | 7,327 | 2,202 | 1,061 |
| resolved 1/0 | 7,260 | 2,173 | 1,053 |
| split 0.5/0.5 (void/tie; excluded from win rates) | 67 | 29 | 8 |
| draw markets ("end in a draw?", binary, kept) | 662 | 130 | 59 |
| finishedTimestamp known (resolved) | 2,928 | 918 | 447 |
| end unknown (no finishedTimestamp; separate table) | 4,332 | 1,255 | 606 |

- Gamma `/markets/keyset` (moneyline, closed, closedTime desc), 120 pages. Rows seen 12,000; distinct conditions 12,000; closedTime span 2026-12-01 23:33 → 2026-12-11 00:57. Dropped: 1,410 outside the windows (Dec 1–2 buffer and Dec 11); 0 non-binary. Windows are complete: paging went past Dec 3 00:00.
- Group mix (resolved, all windows): other 7,007 (table tennis/Setka 2,400+, ITF 1,441, UTR, ATP, CS2, darts…); soccer 2,462; basketball (NBA/WNBA/CBB/CWBB) 810; hockey 207. Only 31 NBA markets closed in Dec 3–9.
- Fee metadata: 100% `feesEnabled=true, feeType=sports_fees_v3, rate 0.05, takerOnly=true` (rebate 0.15 not netted). Spike formula used: fee = s·0.05·p·(1−p).
- Data API `/v2/trades?condition=<id>&limit=1000`, default `taker_only=true` (each fill served once, on its taker side; `side` = taker side). Pages via an opaque `cursor` (`has_more`, `next_cursor`), newest first. Fetched down to finish−60 min (or close−6 h for end-unknown). 1,136,422 unique trade rows; 90 markets needed >1 page and were cursor-paged (none truncated); 184 stopped at the window start by design. 7 prints were stamped after closedTime. Deduped on (tx hash, token, side, size, price, ts, wallet).
- Raw: `raw/gamma/*.json.gz` (120), `raw/trades/*.json.gz` (10,743), `raw/gamma_sports.json`, hub snapshots. SHA256 of every decompressed response body plus its .gz: `MANIFEST.sha256.tsv` (10,867 files; manifest sha256 451003bf8f986562f153cdb0d2462b1a293eac33a4e8c2d6975552a159bc2470).

## Method

- Universe: every binary moneyline market whose closedTime is in the window. Both tokens are eligible, so winners and losers are both measured. Payout comes from Gamma outcomePrices (1/0).
- A print of token X at price p means someone bought X at p. Taker BUY means the taker bought and pays the fee; taker SELL means a resting maker bought, fee 0. The tables show taker-fee edge with maker edge in brackets, plus the share of entries that were taker BUYs.
- Cells: band × Δ = print ts − Gamma `events[0].finishedTimestamp`. **Entry = first print per (condition, token) per cell**, so busy markets do not dominate. Phase view = first print per token per band × {pre-final (−60m,0], post-final (0,close]}.
- y = realized win rate with a Wilson 95% CI. Edge/share = y − p̄ − fee. ROI = Σedge/Σcost. Losses = entries that resolved 0. Print $/day = Σ size·price of all prints in the cell ÷ window days (5 / 2 / 1). Lock = median (closedTime − entry) hours. ROI per locked hour = ROI ÷ median lock. Simple annualized = ROI/h × 8,760, e.g. 0.1%/h ≈ 876% simple (never achievable at scale).
- Sport groups: basketball = nba/wnba/cbb/cwbb; hockey = Gamma tag 100088 or nhl; soccer = tag 100350; other = the rest (euroleague and other basketball fall here). Series → sport via Gamma `/sports`.
- Trials: 6 bands × 5 Δ × 5 groups × 3 windows of descriptive cells (+ phase, end-unknown); **one** pre-registered primary spec. Bands were taken from the brief, not tuned. Holdout was reduced once, with the same code as discovery.
- Scripts: `scripts/collect_gamma.py`, `collect_trades.py`, `build_universe.py`, `analyze.py`, `replay.py`, `render.py`, `manifest.py`. Outputs: `results.json`, `replay.json`, `entries.json`, `universe.json`, `universe_coverage.json`.

## Caveats

1. **Published prints ≠ executable fills.** Post-final prints are almost all sellers hitting resting bids. Our queue position at 0.99/0.999 is unknown, and no historical book depth was available.
2. **Pre-final entries are a probability bet, not deterministic.** Losses are real and roughly match the price.
3. **"Final" = Gamma finishedTimestamp, not an independent result feed.** It looks late: many winners already trade at 0.999 minutes before it, and the last-10-minute pre-final cells are positive in all three windows (e.g. [.97,.99): +0.8¢, +0.5¢, +2.1¢). That fits a lagging finish stamp. It is a new hypothesis to pre-register, not a finding.
4. **Settlement time = Gamma closedTime** (median 79 min after finish; p10 29, p90 122). On-chain redeem time was not read, so the real lock may be longer.
5. **Tennis-heavy.** Only 2–11 basketball/hockey tokens per window are in the primary spec. NBA alone is too thin to call. CS2 and other esports have no finishedTimestamp, so they sit only in the end-unknown table.
6. **Zero losses ≠ deterministic profit.** Resolution, dispute and void risk (104 split markets) are outside this sample's loss count. A split pays 0.5 and would cost ~49% on a 0.99 entry.
7. Fee rate is taken from today's Gamma metadata (`feeSchedule` 0.05), not the fee charged at each historical fill. Rebates are not netted.

## Tables — all sports

#### DISCOVERY — PHASE VIEW, all sports, finish known (first print per token per band x phase)

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | pre-final (-60m,0] | 1561 (1481) | 109 | 0.930 [0.916, 0.942] | 0.9166 | +0.98 (+1.36) | +1.07% | 869,665 | 2.09 | +0.511% | 93% |
| [.95,.97) | pre-final (-60m,0] | 1411 (1375) | 57 | 0.960 [0.948, 0.969] | 0.9557 | +0.18 (+0.39) | +0.19% | 467,368 | 2.06 | +0.092% | 92% |
| [.97,.99) | pre-final (-60m,0] | 1527 (1513) | 30 | 0.980 [0.972, 0.986] | 0.9764 | +0.28 (+0.40) | +0.29% | 813,176 | 2.05 | +0.141% | 89% |
| [.99,.995) | pre-final (-60m,0] | 1320 (1310) | 14 | 0.989 [0.982, 0.994] | 0.9906 | -0.17 (-0.13) | -0.17% | 343,510 | 2.04 | -0.085% | 73% |
| [.995,.999) | pre-final (-60m,0] | 834 (833) | 4 | 0.995 [0.988, 0.998] | 0.9973 | -0.22 (-0.21) | -0.22% | 506,372 | 2.05 | -0.109% | 92% |
| [.999,1) | pre-final (-60m,0] | 1377 (1377) | 0 | 1.000 [0.997, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 820,716 | 2.03 | +0.047% | 64% |
| [.90,.95) | post-final (0,close] | 13 (13) | 0 | 1.000 [0.772, 1.000] | 0.9259 | +7.07 (+7.41) | +7.61% | 1,426 | 2.03 | +3.737% | 85% |
| [.95,.97) | post-final (0,close] | 9 (9) | 0 | 1.000 [0.701, 1.000] | 0.9558 | +4.21 (+4.42) | +4.39% | 1,085 | 2.09 | +2.100% | 89% |
| [.97,.99) | post-final (0,close] | 17 (17) | 0 | 1.000 [0.816, 1.000] | 0.9816 | +1.75 (+1.84) | +1.78% | 3,642 | 2.03 | +0.880% | 71% |
| [.99,.995) | post-final (0,close] | 144 (144) | 0 | 1.000 [0.974, 1.000] | 0.9904 | +0.91 (+0.96) | +0.92% | 22,193 | 0.76 | +1.218% | 12% |
| [.995,.999) | post-final (0,close] | 41 (41) | 0 | 1.000 [0.914, 1.000] | 0.9976 | +0.22 (+0.24) | +0.23% | 32,400 | 1.17 | +0.193% | 68% |
| [.999,1) | post-final (0,close] | 1680 (1680) | 0 | 1.000 [0.998, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 968,334 | 1.56 | +0.061% | 1% |

#### HOLDOUT — PHASE VIEW, all sports, finish known (first print per token per band x phase)

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | pre-final (-60m,0] | 574 (543) | 39 | 0.932 [0.908, 0.950] | 0.9158 | +1.24 (+1.63) | +1.35% | 916,520 | 1.41 | +0.962% | 89% |
| [.95,.97) | pre-final (-60m,0] | 505 (493) | 20 | 0.960 [0.940, 0.974] | 0.9554 | +0.29 (+0.50) | +0.30% | 361,744 | 1.28 | +0.234% | 93% |
| [.97,.99) | pre-final (-60m,0] | 519 (512) | 12 | 0.977 [0.960, 0.987] | 0.9754 | +0.03 (+0.15) | +0.03% | 796,438 | 1.26 | +0.026% | 92% |
| [.99,.995) | pre-final (-60m,0] | 415 (415) | 1 | 0.998 [0.986, 1.000] | 0.9906 | +0.66 (+0.70) | +0.66% | 213,578 | 1.04 | +0.639% | 72% |
| [.995,.999) | pre-final (-60m,0] | 256 (256) | 1 | 0.996 [0.978, 0.999] | 0.9974 | -0.14 (-0.13) | -0.14% | 201,435 | 1.17 | -0.123% | 88% |
| [.999,1) | pre-final (-60m,0] | 476 (476) | 0 | 1.000 [0.992, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 365,403 | 1.01 | +0.094% | 61% |
| [.95,.97) | post-final (0,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9600 | +3.81 (+4.00) | +3.96% | 0 | 0.94 | +4.206% | 0% |
| [.97,.99) | post-final (0,close] | 4 (4) | 0 | 1.000 [0.510, 1.000] | 0.9865 | +1.28 (+1.35) | +1.30% | 17,896 | 0.89 | +1.459% | 25% |
| [.99,.995) | post-final (0,close] | 81 (81) | 0 | 1.000 [0.955, 1.000] | 0.9903 | +0.92 (+0.97) | +0.93% | 42,446 | 0.87 | +1.070% | 2% |
| [.995,.999) | post-final (0,close] | 21 (21) | 0 | 1.000 [0.845, 1.000] | 0.9977 | +0.22 (+0.23) | +0.22% | 32,358 | 1.02 | +0.215% | 62% |
| [.999,1) | post-final (0,close] | 606 (606) | 0 | 1.000 [0.994, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 1,689,340 | 0.86 | +0.111% | 2% |

#### FRESH_DEC10 — PHASE VIEW, all sports, finish known (first print per token per band x phase)

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | pre-final (-60m,0] | 279 (269) | 13 | 0.953 [0.922, 0.973] | 0.9160 | +3.35 (+3.74) | +3.65% | 860,071 | 1.85 | +1.976% | 91% |
| [.95,.97) | pre-final (-60m,0] | 264 (261) | 5 | 0.981 [0.956, 0.992] | 0.9561 | +2.29 (+2.50) | +2.39% | 231,126 | 1.89 | +1.266% | 94% |
| [.97,.99) | pre-final (-60m,0] | 281 (278) | 5 | 0.982 [0.959, 0.992] | 0.9776 | +0.36 (+0.47) | +0.36% | 517,854 | 1.95 | +0.187% | 90% |
| [.99,.995) | pre-final (-60m,0] | 263 (263) | 1 | 0.996 [0.979, 0.999] | 0.9907 | +0.51 (+0.55) | +0.51% | 183,028 | 2.02 | +0.253% | 83% |
| [.995,.999) | pre-final (-60m,0] | 160 (160) | 1 | 0.994 [0.965, 0.999] | 0.9974 | -0.38 (-0.37) | -0.38% | 120,539 | 2.06 | -0.185% | 92% |
| [.999,1) | pre-final (-60m,0] | 281 (281) | 0 | 1.000 [0.987, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 244,156 | 2.01 | +0.047% | 53% |
| [.90,.95) | post-final (0,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9051 | +9.06 (+9.49) | +9.96% | 159 | 0.59 | +16.790% | 100% |
| [.99,.995) | post-final (0,close] | 32 (32) | 0 | 1.000 [0.893, 1.000] | 0.9906 | +0.89 (+0.94) | +0.90% | 27,353 | 0.91 | +0.987% | 0% |
| [.995,.999) | post-final (0,close] | 14 (14) | 0 | 1.000 [0.785, 1.000] | 0.9978 | +0.21 (+0.22) | +0.21% | 39,315 | 1.17 | +0.178% | 86% |
| [.999,1) | post-final (0,close] | 320 (320) | 0 | 1.000 [0.988, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 997,987 | 1.19 | +0.080% | 2% |

#### DISCOVERY — all sports, finish known (entries = first print per token per cell)

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 637 (637) | 44 | 0.931 [0.909, 0.948] | 0.9199 | +0.74 (+1.10) | +0.80% | 269,256 | 2.56 | +0.311% | 95% |
| [.90,.95) | (-30,-10]m | 756 (754) | 57 | 0.925 [0.904, 0.941] | 0.9187 | +0.22 (+0.59) | +0.24% | 347,210 | 2.18 | +0.110% | 91% |
| [.90,.95) | (-10,0]m | 787 (742) | 52 | 0.934 [0.914, 0.949] | 0.9169 | +1.32 (+1.70) | +1.44% | 253,200 | 2.05 | +0.701% | 90% |
| [.90,.95) | (0,+5]m | 4 (4) | 0 | 1.000 [0.510, 1.000] | 0.9207 | +7.56 (+7.93) | +8.18% | 909 | 1.80 | +4.548% | 75% |
| [.90,.95) | (+5m,close] | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9254 | +7.12 (+7.46) | +7.66% | 517 | 2.03 | +3.769% | 90% |
| [.95,.97) | (-60,-30]m | 453 (453) | 18 | 0.960 [0.938, 0.975] | 0.9565 | +0.17 (+0.38) | +0.18% | 151,880 | 2.57 | +0.069% | 93% |
| [.95,.97) | (-30,-10]m | 618 (618) | 32 | 0.948 [0.928, 0.963] | 0.9564 | -1.02 (-0.81) | -1.07% | 182,619 | 2.23 | -0.480% | 94% |
| [.95,.97) | (-10,0]m | 708 (688) | 27 | 0.962 [0.945, 0.974] | 0.9561 | +0.37 (+0.58) | +0.39% | 132,869 | 1.39 | +0.279% | 88% |
| [.95,.97) | (0,+5]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9570 | +4.10 (+4.30) | +4.27% | 178 | 3.58 | +1.192% | 67% |
| [.95,.97) | (+5m,close] | 7 (7) | 0 | 1.000 [0.646, 1.000] | 0.9545 | +4.33 (+4.55) | +4.53% | 907 | 2.07 | +2.189% | 100% |
| [.97,.99) | (-60,-30]m | 428 (428) | 10 | 0.977 [0.958, 0.987] | 0.9774 | -0.18 (-0.07) | -0.19% | 165,524 | 2.61 | -0.072% | 91% |
| [.97,.99) | (-30,-10]m | 709 (709) | 24 | 0.966 [0.950, 0.977] | 0.9766 | -1.16 (-1.05) | -1.19% | 444,425 | 2.24 | -0.532% | 86% |
| [.97,.99) | (-10,0]m | 822 (813) | 11 | 0.987 [0.976, 0.993] | 0.9773 | +0.82 (+0.93) | +0.84% | 203,227 | 1.07 | +0.781% | 88% |
| [.97,.99) | (0,+5]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9838 | +1.54 (+1.62) | +1.56% | 3,265 | 2.02 | +0.773% | 50% |
| [.97,.99) | (+5m,close] | 9 (9) | 0 | 1.000 [0.701, 1.000] | 0.9796 | +1.94 (+2.04) | +1.98% | 377 | 2.03 | +0.977% | 89% |
| [.99,.995) | (-60,-30]m | 210 (210) | 2 | 0.990 [0.966, 0.997] | 0.9912 | -0.12 (-0.07) | -0.12% | 38,463 | 2.59 | -0.045% | 83% |
| [.99,.995) | (-30,-10]m | 495 (495) | 8 | 0.984 [0.968, 0.992] | 0.9909 | -0.75 (-0.71) | -0.76% | 183,975 | 2.24 | -0.339% | 75% |
| [.99,.995) | (-10,0]m | 862 (858) | 5 | 0.994 [0.986, 0.998] | 0.9906 | +0.31 (+0.36) | +0.31% | 121,072 | 2.02 | +0.156% | 66% |
| [.99,.995) | (0,+5]m | 117 (117) | 0 | 1.000 [0.968, 1.000] | 0.9901 | +0.94 (+0.99) | +0.95% | 13,718 | 0.75 | +1.272% | 3% |
| [.99,.995) | (+5m,close] | 42 (42) | 0 | 1.000 [0.916, 1.000] | 0.9913 | +0.82 (+0.87) | +0.83% | 8,475 | 1.11 | +0.748% | 33% |
| [.995,.999) | (-60,-30]m | 127 (127) | 0 | 1.000 [0.971, 1.000] | 0.9969 | +0.29 (+0.31) | +0.29% | 33,577 | 2.60 | +0.112% | 91% |
| [.995,.999) | (-30,-10]m | 317 (317) | 2 | 0.994 [0.977, 0.998] | 0.9970 | -0.34 (-0.33) | -0.34% | 211,089 | 2.25 | -0.153% | 92% |
| [.995,.999) | (-10,0]m | 583 (583) | 2 | 0.997 [0.988, 0.999] | 0.9976 | -0.12 (-0.10) | -0.12% | 261,706 | 2.03 | -0.057% | 91% |
| [.995,.999) | (0,+5]m | 21 (21) | 0 | 1.000 [0.845, 1.000] | 0.9980 | +0.19 (+0.20) | +0.19% | 9,562 | 2.02 | +0.094% | 90% |
| [.995,.999) | (+5m,close] | 24 (24) | 0 | 1.000 [0.862, 1.000] | 0.9974 | +0.25 (+0.26) | +0.25% | 22,837 | 0.85 | +0.290% | 46% |
| [.999,1) | (-60,-30]m | 67 (67) | 0 | 1.000 [0.946, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 66,857 | 2.60 | +0.037% | 81% |
| [.999,1) | (-30,-10]m | 244 (244) | 0 | 1.000 [0.984, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 171,441 | 2.25 | +0.042% | 80% |
| [.999,1) | (-10,0]m | 1246 (1246) | 0 | 1.000 [0.997, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 582,418 | 2.02 | +0.047% | 56% |
| [.999,1) | (0,+5]m | 1223 (1223) | 0 | 1.000 [0.997, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 525,191 | 1.91 | +0.050% | 1% |
| [.999,1) | (+5m,close] | 1397 (1397) | 0 | 1.000 [0.997, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 443,142 | 1.17 | +0.081% | 1% |

#### HOLDOUT — all sports, finish known (entries = first print per token per cell)

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 256 (256) | 19 | 0.926 [0.887, 0.952] | 0.9172 | +0.48 (+0.85) | +0.52% | 273,213 | 1.71 | +0.301% | 91% |
| [.90,.95) | (-30,-10]m | 273 (272) | 17 | 0.938 [0.903, 0.961] | 0.9192 | +1.49 (+1.86) | +1.61% | 312,470 | 1.27 | +1.263% | 91% |
| [.90,.95) | (-10,0]m | 293 (284) | 11 | 0.962 [0.934, 0.979] | 0.9185 | +4.02 (+4.39) | +4.36% | 330,837 | 0.99 | +4.413% | 86% |
| [.95,.97) | (-60,-30]m | 146 (146) | 10 | 0.932 [0.879, 0.962] | 0.9551 | -2.58 (-2.36) | -2.69% | 99,175 | 1.68 | -1.600% | 94% |
| [.95,.97) | (-30,-10]m | 233 (233) | 9 | 0.961 [0.928, 0.980] | 0.9565 | +0.28 (+0.49) | +0.29% | 154,191 | 1.32 | +0.223% | 93% |
| [.95,.97) | (-10,0]m | 249 (247) | 4 | 0.984 [0.959, 0.994] | 0.9564 | +2.54 (+2.75) | +2.65% | 108,378 | 0.98 | +2.719% | 88% |
| [.95,.97) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9600 | +3.81 (+4.00) | +3.96% | 0 | 0.94 | +4.206% | 0% |
| [.97,.99) | (-60,-30]m | 133 (133) | 2 | 0.985 [0.947, 0.996] | 0.9755 | +0.83 (+0.95) | +0.85% | 344,457 | 1.70 | +0.498% | 94% |
| [.97,.99) | (-30,-10]m | 221 (221) | 5 | 0.977 [0.948, 0.990] | 0.9760 | +0.02 (+0.14) | +0.02% | 201,715 | 1.32 | +0.018% | 93% |
| [.97,.99) | (-10,0]m | 301 (297) | 5 | 0.983 [0.962, 0.993] | 0.9770 | +0.53 (+0.64) | +0.54% | 250,265 | 0.97 | +0.556% | 85% |
| [.97,.99) | (0,+5]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9853 | +1.39 (+1.47) | +1.41% | 17,894 | 0.77 | +1.831% | 0% |
| [.97,.99) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 1 | 1.01 | +0.950% | 100% |
| [.99,.995) | (-60,-30]m | 46 (46) | 0 | 1.000 [0.923, 1.000] | 0.9908 | +0.87 (+0.92) | +0.88% | 13,736 | 1.93 | +0.457% | 85% |
| [.99,.995) | (-30,-10]m | 119 (119) | 1 | 0.992 [0.954, 0.999] | 0.9907 | +0.05 (+0.09) | +0.05% | 82,398 | 1.33 | +0.035% | 76% |
| [.99,.995) | (-10,0]m | 300 (300) | 0 | 1.000 [0.987, 1.000] | 0.9906 | +0.89 (+0.94) | +0.90% | 117,444 | 0.96 | +0.939% | 65% |
| [.99,.995) | (0,+5]m | 72 (72) | 0 | 1.000 [0.949, 1.000] | 0.9901 | +0.94 (+0.99) | +0.95% | 30,633 | 0.88 | +1.077% | 0% |
| [.99,.995) | (+5m,close] | 20 (20) | 0 | 1.000 [0.839, 1.000] | 0.9909 | +0.86 (+0.91) | +0.87% | 11,813 | 0.83 | +1.057% | 10% |
| [.995,.999) | (-60,-30]m | 30 (30) | 0 | 1.000 [0.886, 1.000] | 0.9970 | +0.29 (+0.30) | +0.29% | 29,388 | 2.54 | +0.113% | 97% |
| [.995,.999) | (-30,-10]m | 85 (85) | 1 | 0.988 [0.936, 0.998] | 0.9972 | -0.91 (-0.90) | -0.92% | 87,819 | 1.33 | -0.690% | 91% |
| [.995,.999) | (-10,0]m | 180 (180) | 0 | 1.000 [0.979, 1.000] | 0.9976 | +0.23 (+0.24) | +0.23% | 84,228 | 1.05 | +0.219% | 86% |
| [.995,.999) | (0,+5]m | 16 (16) | 0 | 1.000 [0.806, 1.000] | 0.9981 | +0.18 (+0.19) | +0.18% | 14,612 | 1.04 | +0.176% | 75% |
| [.995,.999) | (+5m,close] | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9968 | +0.30 (+0.32) | +0.30% | 17,745 | 0.76 | +0.399% | 40% |
| [.999,1) | (-60,-30]m | 27 (27) | 0 | 1.000 [0.875, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 24,147 | 2.55 | +0.037% | 56% |
| [.999,1) | (-30,-10]m | 67 (67) | 0 | 1.000 [0.946, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 125,938 | 1.32 | +0.072% | 73% |
| [.999,1) | (-10,0]m | 429 (429) | 0 | 1.000 [0.991, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 215,317 | 0.99 | +0.096% | 56% |
| [.999,1) | (0,+5]m | 458 (458) | 0 | 1.000 [0.992, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 891,494 | 0.89 | +0.106% | 2% |
| [.999,1) | (+5m,close] | 471 (471) | 0 | 1.000 [0.992, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 797,846 | 0.72 | +0.131% | 1% |

#### FRESH_DEC10 — all sports, finish known (entries = first print per token per cell)

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 100 (100) | 7 | 0.930 [0.863, 0.966] | 0.9190 | +0.73 (+1.10) | +0.79% | 231,849 | 1.98 | +0.400% | 91% |
| [.90,.95) | (-30,-10]m | 126 (125) | 2 | 0.984 [0.944, 0.996] | 0.9197 | +6.08 (+6.45) | +6.58% | 351,764 | 1.54 | +4.282% | 90% |
| [.90,.95) | (-10,0]m | 157 (153) | 4 | 0.975 [0.936, 0.990] | 0.9159 | +5.48 (+5.87) | +5.96% | 276,459 | 1.48 | +4.026% | 89% |
| [.90,.95) | (0,+5]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9051 | +9.06 (+9.49) | +9.96% | 159 | 0.59 | +16.790% | 100% |
| [.95,.97) | (-60,-30]m | 81 (81) | 3 | 0.963 [0.897, 0.987] | 0.9576 | +0.34 (+0.54) | +0.35% | 52,299 | 2.17 | +0.162% | 91% |
| [.95,.97) | (-30,-10]m | 102 (102) | 1 | 0.990 [0.947, 0.998] | 0.9571 | +3.10 (+3.31) | +3.24% | 84,497 | 1.66 | +1.953% | 93% |
| [.95,.97) | (-10,0]m | 146 (146) | 1 | 0.993 [0.962, 0.999] | 0.9558 | +3.52 (+3.73) | +3.67% | 94,330 | 1.37 | +2.679% | 92% |
| [.97,.99) | (-60,-30]m | 76 (76) | 4 | 0.947 [0.872, 0.979] | 0.9782 | -3.19 (-3.09) | -3.26% | 135,352 | 2.56 | -1.272% | 91% |
| [.97,.99) | (-30,-10]m | 119 (119) | 2 | 0.983 [0.941, 0.995] | 0.9785 | +0.37 (+0.47) | +0.37% | 105,038 | 1.69 | +0.222% | 93% |
| [.97,.99) | (-10,0]m | 169 (169) | 0 | 1.000 [0.978, 1.000] | 0.9784 | +2.05 (+2.16) | +2.10% | 277,464 | 1.46 | +1.438% | 85% |
| [.99,.995) | (-60,-30]m | 48 (48) | 1 | 0.979 [0.891, 0.996] | 0.9911 | -1.23 (-1.19) | -1.24% | 63,709 | 2.65 | -0.470% | 79% |
| [.99,.995) | (-30,-10]m | 75 (75) | 0 | 1.000 [0.951, 1.000] | 0.9908 | +0.87 (+0.92) | +0.88% | 42,718 | 2.20 | +0.399% | 79% |
| [.99,.995) | (-10,0]m | 180 (180) | 0 | 1.000 [0.979, 1.000] | 0.9907 | +0.88 (+0.93) | +0.89% | 76,602 | 1.36 | +0.656% | 82% |
| [.99,.995) | (0,+5]m | 27 (27) | 0 | 1.000 [0.875, 1.000] | 0.9904 | +0.91 (+0.96) | +0.92% | 15,332 | 0.96 | +0.956% | 0% |
| [.99,.995) | (+5m,close] | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9915 | +0.81 (+0.85) | +0.82% | 12,021 | 0.87 | +0.936% | 0% |
| [.995,.999) | (-60,-30]m | 28 (28) | 0 | 1.000 [0.879, 1.000] | 0.9969 | +0.29 (+0.31) | +0.29% | 46,810 | 2.66 | +0.111% | 86% |
| [.995,.999) | (-30,-10]m | 56 (56) | 1 | 0.982 [0.906, 0.997] | 0.9971 | -1.51 (-1.49) | -1.51% | 16,187 | 2.32 | -0.653% | 89% |
| [.995,.999) | (-10,0]m | 108 (108) | 0 | 1.000 [0.966, 1.000] | 0.9977 | +0.22 (+0.23) | +0.22% | 57,542 | 1.79 | +0.123% | 94% |
| [.995,.999) | (0,+5]m | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9977 | +0.21 (+0.23) | +0.21% | 6,481 | 1.18 | +0.182% | 90% |
| [.995,.999) | (+5m,close] | 7 (7) | 0 | 1.000 [0.646, 1.000] | 0.9979 | +0.20 (+0.21) | +0.20% | 32,834 | 0.83 | +0.244% | 57% |
| [.999,1) | (-60,-30]m | 21 (21) | 0 | 1.000 [0.845, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 13,718 | 2.61 | +0.036% | 90% |
| [.999,1) | (-30,-10]m | 46 (46) | 0 | 1.000 [0.923, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 27,461 | 2.32 | +0.041% | 74% |
| [.999,1) | (-10,0]m | 257 (257) | 0 | 1.000 [0.985, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 202,977 | 1.42 | +0.067% | 42% |
| [.999,1) | (0,+5]m | 258 (258) | 0 | 1.000 [0.985, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 428,797 | 1.22 | +0.078% | 2% |
| [.999,1) | (+5m,close] | 253 (253) | 0 | 1.000 [0.985, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 569,191 | 1.09 | +0.087% | 1% |

#### DISCOVERY — END UNKNOWN (no finishedTimestamp), prints in the last 6 h before closedTime

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 1102 (1031) | 94 | 0.915 [0.897, 0.930] | 0.9153 | -0.45 (-0.06) | -0.49% | 384,718 | 3.08 | -0.158% | 96% |
| [.95,.97) | 902 (881) | 41 | 0.955 [0.939, 0.966] | 0.9567 | -0.42 (-0.21) | -0.44% | 162,963 | 2.74 | -0.159% | 96% |
| [.97,.99) | 829 (819) | 18 | 0.978 [0.966, 0.986] | 0.9769 | +0.02 (+0.13) | +0.02% | 247,311 | 2.80 | +0.008% | 94% |
| [.99,.995) | 846 (841) | 9 | 0.989 [0.980, 0.994] | 0.9906 | -0.17 (-0.12) | -0.17% | 164,783 | 2.52 | -0.067% | 66% |
| [.995,.999) | 479 (478) | 1 | 0.998 [0.988, 1.000] | 0.9972 | +0.06 (+0.07) | +0.06% | 230,698 | 2.40 | +0.025% | 86% |
| [.999,1) | 1400 (1400) | 0 | 1.000 [0.997, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 2,566,591 | 2.13 | +0.045% | 51% |

#### HOLDOUT — END UNKNOWN (no finishedTimestamp), prints in the last 6 h before closedTime

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 241 (229) | 16 | 0.934 [0.895, 0.959] | 0.9162 | +1.36 (+1.74) | +1.48% | 113,908 | 3.69 | +0.400% | 97% |
| [.95,.97) | 209 (204) | 7 | 0.967 [0.932, 0.984] | 0.9560 | +0.84 (+1.05) | +0.88% | 54,688 | 3.15 | +0.278% | 95% |
| [.97,.99) | 193 (193) | 0 | 1.000 [0.980, 1.000] | 0.9757 | +2.31 (+2.43) | +2.37% | 75,192 | 2.87 | +0.825% | 93% |
| [.99,.995) | 210 (210) | 0 | 1.000 [0.982, 1.000] | 0.9904 | +0.91 (+0.96) | +0.92% | 64,940 | 2.78 | +0.332% | 74% |
| [.995,.999) | 128 (128) | 0 | 1.000 [0.971, 1.000] | 0.9972 | +0.27 (+0.28) | +0.27% | 74,221 | 2.57 | +0.105% | 80% |
| [.999,1) | 297 (297) | 0 | 1.000 [0.987, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 598,848 | 2.35 | +0.041% | 51% |

#### FRESH_DEC10 — END UNKNOWN (no finishedTimestamp), prints in the last 6 h before closedTime

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 94 (88) | 7 | 0.926 [0.854, 0.963] | 0.9137 | +0.79 (+1.18) | +0.86% | 224,918 | 3.28 | +0.261% | 94% |
| [.95,.97) | 83 (82) | 1 | 0.988 [0.935, 0.998] | 0.9553 | +3.05 (+3.26) | +3.19% | 80,020 | 3.00 | +1.061% | 93% |
| [.97,.99) | 96 (96) | 0 | 1.000 [0.962, 1.000] | 0.9774 | +2.15 (+2.26) | +2.20% | 158,804 | 2.84 | +0.774% | 98% |
| [.99,.995) | 94 (94) | 0 | 1.000 [0.961, 1.000] | 0.9904 | +0.91 (+0.96) | +0.92% | 60,298 | 2.49 | +0.368% | 72% |
| [.995,.999) | 50 (50) | 0 | 1.000 [0.929, 1.000] | 0.9970 | +0.28 (+0.30) | +0.28% | 118,488 | 2.36 | +0.120% | 78% |
| [.999,1) | 195 (195) | 0 | 1.000 [0.981, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 1,913,235 | 2.05 | +0.046% | 62% |

## Appendix — per sport group (basketball / hockey / soccer / other)

#### discovery — basketball

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 125 (125) | 7 | 0.944 [0.889, 0.973] | 0.9212 | +1.91 (+2.28) | +2.07% | 67,719 | 2.76 | +0.750% | 95% |
| [.90,.95) | (-30,-10]m | 123 (123) | 10 | 0.919 [0.857, 0.955] | 0.9234 | -0.82 (-0.47) | -0.88% | 83,064 | 2.31 | -0.383% | 92% |
| [.90,.95) | (-10,0]m | 52 (52) | 1 | 0.981 [0.899, 0.997] | 0.9233 | +5.39 (+5.74) | +5.82% | 23,404 | 2.11 | +2.756% | 88% |
| [.90,.95) | (0,+5]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9100 | +8.59 (+9.00) | +9.40% | 6 | 2.09 | +4.490% | 100% |
| [.95,.97) | (-60,-30]m | 85 (85) | 2 | 0.976 [0.918, 0.994] | 0.9586 | +1.59 (+1.78) | +1.65% | 39,427 | 2.68 | +0.617% | 96% |
| [.95,.97) | (-30,-10]m | 128 (128) | 4 | 0.969 [0.922, 0.988] | 0.9576 | +0.91 (+1.11) | +0.95% | 57,449 | 2.31 | +0.411% | 95% |
| [.95,.97) | (-10,0]m | 70 (69) | 1 | 0.986 [0.923, 0.997] | 0.9590 | +2.48 (+2.67) | +2.58% | 11,293 | 2.11 | +1.220% | 84% |
| [.95,.97) | (0,+5]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9500 | +4.76 (+5.00) | +5.00% | 115 | 2.09 | +2.393% | 100% |
| [.97,.99) | (-60,-30]m | 117 (117) | 2 | 0.983 [0.940, 0.995] | 0.9797 | +0.22 (+0.32) | +0.23% | 26,496 | 2.74 | +0.082% | 93% |
| [.97,.99) | (-30,-10]m | 156 (156) | 4 | 0.974 [0.936, 0.990] | 0.9766 | -0.34 (-0.23) | -0.35% | 125,891 | 2.32 | -0.151% | 88% |
| [.97,.99) | (-10,0]m | 112 (112) | 0 | 1.000 [0.967, 1.000] | 0.9791 | +1.99 (+2.09) | +2.03% | 48,405 | 2.09 | +0.970% | 84% |
| [.97,.99) | (0,+5]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9822 | +1.69 (+1.78) | +1.72% | 984 | 2.03 | +0.850% | 67% |
| [.99,.995) | (-60,-30]m | 65 (65) | 0 | 1.000 [0.944, 1.000] | 0.9911 | +0.84 (+0.89) | +0.85% | 2,510 | 2.71 | +0.313% | 83% |
| [.99,.995) | (-30,-10]m | 144 (144) | 2 | 0.986 [0.951, 0.996] | 0.9909 | -0.53 (-0.48) | -0.53% | 126,497 | 2.30 | -0.232% | 70% |
| [.99,.995) | (-10,0]m | 140 (140) | 0 | 1.000 [0.973, 1.000] | 0.9908 | +0.87 (+0.92) | +0.88% | 33,503 | 2.07 | +0.425% | 53% |
| [.99,.995) | (0,+5]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 405 | 2.01 | +0.478% | 12% |
| [.99,.995) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 2,074 | 1.92 | +0.499% | 0% |
| [.995,.999) | (-60,-30]m | 33 (33) | 0 | 1.000 [0.896, 1.000] | 0.9978 | +0.21 (+0.22) | +0.21% | 13,046 | 2.70 | +0.078% | 100% |
| [.995,.999) | (-30,-10]m | 76 (76) | 0 | 1.000 [0.952, 1.000] | 0.9973 | +0.26 (+0.27) | +0.26% | 105,609 | 2.28 | +0.113% | 96% |
| [.995,.999) | (-10,0]m | 144 (144) | 0 | 1.000 [0.974, 1.000] | 0.9980 | +0.19 (+0.20) | +0.19% | 131,332 | 2.03 | +0.092% | 94% |
| [.995,.999) | (0,+5]m | 11 (11) | 0 | 1.000 [0.741, 1.000] | 0.9981 | +0.18 (+0.19) | +0.18% | 2,330 | 2.03 | +0.090% | 100% |
| [.995,.999) | (+5m,close] | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9972 | +0.27 (+0.28) | +0.27% | 2,251 | 1.08 | +0.245% | 20% |
| [.999,1) | (-60,-30]m | 18 (18) | 0 | 1.000 [0.824, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 33,711 | 2.66 | +0.036% | 72% |
| [.999,1) | (-30,-10]m | 66 (66) | 0 | 1.000 [0.945, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 77,452 | 2.30 | +0.041% | 65% |
| [.999,1) | (-10,0]m | 218 (218) | 0 | 1.000 [0.983, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 204,873 | 2.03 | +0.047% | 46% |
| [.999,1) | (0,+5]m | 213 (213) | 0 | 1.000 [0.982, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 144,756 | 1.99 | +0.048% | 5% |
| [.999,1) | (+5m,close] | 268 (268) | 0 | 1.000 [0.986, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 79,565 | 1.71 | +0.056% | 0% |

#### holdout — basketball

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 28 (28) | 1 | 0.964 [0.823, 0.994] | 0.9134 | +4.69 (+5.09) | +5.11% | 97,040 | 2.80 | +1.828% | 96% |
| [.90,.95) | (-30,-10]m | 25 (25) | 2 | 0.920 [0.750, 0.978] | 0.9173 | -0.11 (+0.27) | -0.12% | 117,435 | 2.29 | -0.050% | 92% |
| [.90,.95) | (-10,0]m | 12 (12) | 0 | 1.000 [0.757, 1.000] | 0.9196 | +7.67 (+8.04) | +8.31% | 34,635 | 2.11 | +3.944% | 75% |
| [.95,.97) | (-60,-30]m | 19 (19) | 1 | 0.947 [0.754, 0.991] | 0.9547 | -0.95 (-0.73) | -0.99% | 25,192 | 2.67 | -0.370% | 100% |
| [.95,.97) | (-30,-10]m | 22 (22) | 0 | 1.000 [0.851, 1.000] | 0.9585 | +3.96 (+4.15) | +4.12% | 19,130 | 2.36 | +1.745% | 86% |
| [.95,.97) | (-10,0]m | 15 (15) | 0 | 1.000 [0.796, 1.000] | 0.9599 | +3.82 (+4.01) | +3.97% | 2,819 | 2.11 | +1.881% | 67% |
| [.97,.99) | (-60,-30]m | 25 (25) | 0 | 1.000 [0.867, 1.000] | 0.9788 | +2.02 (+2.12) | +2.06% | 102,848 | 2.68 | +0.771% | 100% |
| [.97,.99) | (-30,-10]m | 30 (30) | 1 | 0.967 [0.833, 0.994] | 0.9775 | -1.19 (-1.08) | -1.22% | 53,398 | 2.33 | -0.522% | 87% |
| [.97,.99) | (-10,0]m | 19 (19) | 0 | 1.000 [0.832, 1.000] | 0.9763 | +2.25 (+2.37) | +2.30% | 81,755 | 2.11 | +1.093% | 95% |
| [.99,.995) | (-60,-30]m | 14 (14) | 0 | 1.000 [0.785, 1.000] | 0.9909 | +0.86 (+0.91) | +0.87% | 7,346 | 2.77 | +0.315% | 86% |
| [.99,.995) | (-30,-10]m | 26 (26) | 0 | 1.000 [0.871, 1.000] | 0.9903 | +0.92 (+0.97) | +0.93% | 38,751 | 2.36 | +0.395% | 73% |
| [.99,.995) | (-10,0]m | 26 (26) | 0 | 1.000 [0.871, 1.000] | 0.9906 | +0.89 (+0.94) | +0.90% | 19,686 | 2.11 | +0.428% | 69% |
| [.99,.995) | (0,+5]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 10 | 0.26 | +3.730% | 0% |
| [.995,.999) | (-60,-30]m | 12 (12) | 0 | 1.000 [0.757, 1.000] | 0.9979 | +0.20 (+0.21) | +0.20% | 5,732 | 2.70 | +0.074% | 100% |
| [.995,.999) | (-30,-10]m | 27 (27) | 0 | 1.000 [0.875, 1.000] | 0.9977 | +0.22 (+0.23) | +0.22% | 54,951 | 2.27 | +0.096% | 96% |
| [.995,.999) | (-10,0]m | 27 (27) | 0 | 1.000 [0.875, 1.000] | 0.9980 | +0.19 (+0.20) | +0.19% | 9,102 | 2.02 | +0.094% | 96% |
| [.995,.999) | (0,+5]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 111 | 2.02 | +0.047% | 100% |
| [.999,1) | (-60,-30]m | 12 (12) | 0 | 1.000 [0.757, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 15,196 | 2.66 | +0.036% | 75% |
| [.999,1) | (-30,-10]m | 21 (21) | 0 | 1.000 [0.845, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 83,698 | 2.28 | +0.042% | 86% |
| [.999,1) | (-10,0]m | 36 (36) | 0 | 1.000 [0.904, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 46,687 | 2.03 | +0.047% | 47% |
| [.999,1) | (0,+5]m | 41 (41) | 0 | 1.000 [0.914, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 76,441 | 2.00 | +0.048% | 5% |
| [.999,1) | (+5m,close] | 50 (50) | 0 | 1.000 [0.929, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 54,392 | 1.57 | +0.061% | 0% |

#### fresh_dec10 — basketball

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9162 | +7.99 (+8.38) | +8.69% | 2,931 | 2.79 | +3.113% | 88% |
| [.90,.95) | (-30,-10]m | 16 (16) | 0 | 1.000 [0.806, 1.000] | 0.9196 | +7.68 (+8.04) | +8.31% | 7,884 | 2.27 | +3.668% | 94% |
| [.90,.95) | (-10,0]m | 7 (7) | 0 | 1.000 [0.646, 1.000] | 0.9209 | +7.54 (+7.91) | +8.16% | 2,998 | 2.12 | +3.841% | 100% |
| [.95,.97) | (-60,-30]m | 13 (13) | 0 | 1.000 [0.772, 1.000] | 0.9603 | +3.78 (+3.97) | +3.93% | 3,055 | 2.85 | +1.379% | 100% |
| [.95,.97) | (-30,-10]m | 19 (19) | 1 | 0.947 [0.754, 0.991] | 0.9575 | -1.21 (-1.01) | -1.27% | 10,256 | 2.28 | -0.555% | 95% |
| [.95,.97) | (-10,0]m | 9 (9) | 0 | 1.000 [0.701, 1.000] | 0.9613 | +3.68 (+3.87) | +3.83% | 6,202 | 2.14 | +1.785% | 78% |
| [.97,.99) | (-60,-30]m | 21 (21) | 1 | 0.952 [0.773, 0.992] | 0.9792 | -2.78 (-2.68) | -2.84% | 6,374 | 2.73 | -1.040% | 86% |
| [.97,.99) | (-30,-10]m | 23 (23) | 0 | 1.000 [0.857, 1.000] | 0.9802 | +1.89 (+1.98) | +1.92% | 16,422 | 2.29 | +0.841% | 87% |
| [.97,.99) | (-10,0]m | 16 (16) | 0 | 1.000 [0.806, 1.000] | 0.9795 | +1.95 (+2.05) | +1.99% | 8,090 | 2.13 | +0.934% | 94% |
| [.99,.995) | (-60,-30]m | 15 (15) | 1 | 0.933 [0.702, 0.988] | 0.9912 | -5.83 (-5.79) | -5.88% | 31,835 | 2.78 | -2.118% | 87% |
| [.99,.995) | (-30,-10]m | 20 (20) | 0 | 1.000 [0.839, 1.000] | 0.9910 | +0.86 (+0.90) | +0.87% | 3,957 | 2.37 | +0.366% | 80% |
| [.99,.995) | (-10,0]m | 20 (20) | 0 | 1.000 [0.839, 1.000] | 0.9916 | +0.80 (+0.84) | +0.81% | 14,002 | 2.10 | +0.384% | 80% |
| [.99,.995) | (0,+5]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 2,831 | 2.01 | +0.477% | 0% |
| [.99,.995) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9941 | +0.56 (+0.59) | +0.57% | 10,047 | 1.88 | +0.301% | 0% |
| [.995,.999) | (-60,-30]m | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9968 | +0.30 (+0.32) | +0.30% | 3,256 | 2.63 | +0.115% | 100% |
| [.995,.999) | (-30,-10]m | 21 (21) | 1 | 0.952 [0.773, 0.992] | 0.9973 | -4.50 (-4.49) | -4.51% | 6,684 | 2.40 | -1.882% | 95% |
| [.995,.999) | (-10,0]m | 22 (22) | 0 | 1.000 [0.851, 1.000] | 0.9976 | +0.22 (+0.24) | +0.22% | 25,342 | 2.08 | +0.108% | 100% |
| [.995,.999) | (0,+5]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9969 | +0.29 (+0.31) | +0.29% | 68 | 2.03 | +0.145% | 100% |
| [.995,.999) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9970 | +0.29 (+0.30) | +0.29% | 625 | 1.87 | +0.153% | 0% |
| [.999,1) | (-60,-30]m | 6 (6) | 0 | 1.000 [0.610, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 767 | 2.74 | +0.035% | 100% |
| [.999,1) | (-30,-10]m | 15 (15) | 0 | 1.000 [0.796, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 13,939 | 2.40 | +0.040% | 73% |
| [.999,1) | (-10,0]m | 30 (30) | 0 | 1.000 [0.886, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 69,761 | 2.04 | +0.047% | 50% |
| [.999,1) | (0,+5]m | 32 (32) | 0 | 1.000 [0.893, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 49,659 | 2.00 | +0.047% | 3% |
| [.999,1) | (+5m,close] | 30 (30) | 0 | 1.000 [0.886, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 45,334 | 1.84 | +0.052% | 0% |

#### discovery — hockey

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 9 (9) | 1 | 0.889 [0.565, 0.980] | 0.9133 | -2.84 (-2.44) | -3.10% | 1,027 | 0.93 | -3.338% | 78% |
| [.90,.95) | (-30,-10]m | 11 (11) | 2 | 0.818 [0.523, 0.949] | 0.9062 | -9.23 (-8.80) | -10.13% | 1,830 | 0.57 | -17.834% | 91% |
| [.90,.95) | (-10,0]m | 24 (24) | 0 | 1.000 [0.862, 1.000] | 0.9112 | +8.48 (+8.88) | +9.27% | 4,995 | 0.38 | +24.125% | 75% |
| [.95,.97) | (-60,-30]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9575 | +4.05 (+4.25) | +4.22% | 637 | 1.21 | +3.495% | 88% |
| [.95,.97) | (-30,-10]m | 9 (9) | 1 | 0.889 [0.565, 0.980] | 0.9577 | -7.08 (-6.88) | -7.38% | 1,953 | 0.74 | -9.968% | 100% |
| [.95,.97) | (-10,0]m | 18 (18) | 0 | 1.000 [0.824, 1.000] | 0.9529 | +4.49 (+4.71) | +4.70% | 806 | 0.31 | +15.071% | 94% |
| [.97,.99) | (-60,-30]m | 4 (4) | 0 | 1.000 [0.510, 1.000] | 0.9742 | +2.45 (+2.58) | +2.51% | 11,531 | 1.16 | +2.162% | 75% |
| [.97,.99) | (-30,-10]m | 9 (9) | 0 | 1.000 [0.701, 1.000] | 0.9758 | +2.31 (+2.42) | +2.36% | 1,144 | 0.58 | +4.048% | 78% |
| [.97,.99) | (-10,0]m | 20 (20) | 0 | 1.000 [0.839, 1.000] | 0.9765 | +2.23 (+2.35) | +2.28% | 2,771 | 0.29 | +8.015% | 85% |
| [.99,.995) | (-60,-30]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9914 | +0.82 (+0.86) | +0.82% | 730 | 1.03 | +0.798% | 80% |
| [.99,.995) | (-30,-10]m | 11 (11) | 0 | 1.000 [0.741, 1.000] | 0.9911 | +0.85 (+0.89) | +0.86% | 1,021 | 0.65 | +1.327% | 64% |
| [.99,.995) | (-10,0]m | 28 (28) | 0 | 1.000 [0.879, 1.000] | 0.9906 | +0.89 (+0.94) | +0.90% | 6,711 | 0.28 | +3.154% | 86% |
| [.99,.995) | (0,+5]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 276 | 0.25 | +3.875% | 0% |
| [.995,.999) | (-60,-30]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9966 | +0.33 (+0.34) | +0.33% | 1,710 | 1.12 | +0.291% | 100% |
| [.995,.999) | (-30,-10]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9963 | +0.35 (+0.37) | +0.35% | 2,824 | 0.51 | +0.699% | 88% |
| [.995,.999) | (-10,0]m | 16 (16) | 0 | 1.000 [0.806, 1.000] | 0.9966 | +0.32 (+0.34) | +0.32% | 11,328 | 0.38 | +0.838% | 81% |
| [.999,1) | (-60,-30]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 53 | 1.20 | +0.080% | 0% |
| [.999,1) | (-30,-10]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 366 | 0.55 | +0.172% | 33% |
| [.999,1) | (-10,0]m | 21 (21) | 0 | 1.000 [0.845, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 3,345 | 0.29 | +0.328% | 29% |
| [.999,1) | (0,+5]m | 30 (30) | 0 | 1.000 [0.886, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 10,976 | 0.25 | +0.384% | 0% |
| [.999,1) | (+5m,close] | 33 (33) | 0 | 1.000 [0.896, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 4,343 | 0.15 | +0.622% | 0% |

#### holdout — hockey

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 8 (8) | 1 | 0.875 [0.529, 0.978] | 0.9245 | -5.30 (-4.95) | -5.71% | 4,256 | 1.17 | -4.894% | 75% |
| [.90,.95) | (-30,-10]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9211 | +7.53 (+7.89) | +8.14% | 694 | 0.65 | +12.591% | 80% |
| [.90,.95) | (-10,0]m | 6 (6) | 0 | 1.000 [0.610, 1.000] | 0.9110 | +8.50 (+8.90) | +9.28% | 3,997 | 0.37 | +25.081% | 83% |
| [.95,.97) | (-60,-30]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9537 | +4.41 (+4.63) | +4.62% | 2,047 | 1.22 | +3.796% | 100% |
| [.95,.97) | (-30,-10]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9530 | +4.48 (+4.70) | +4.69% | 2,125 | 0.71 | +6.607% | 100% |
| [.95,.97) | (-10,0]m | 4 (4) | 0 | 1.000 [0.510, 1.000] | 0.9608 | +3.73 (+3.92) | +3.88% | 147 | 0.30 | +12.981% | 100% |
| [.97,.99) | (-60,-30]m | 4 (4) | 0 | 1.000 [0.510, 1.000] | 0.9738 | +2.50 (+2.63) | +2.56% | 581 | 1.11 | +2.297% | 100% |
| [.97,.99) | (-30,-10]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9768 | +2.21 (+2.32) | +2.26% | 8,498 | 0.73 | +3.103% | 80% |
| [.97,.99) | (-10,0]m | 7 (7) | 0 | 1.000 [0.646, 1.000] | 0.9771 | +2.18 (+2.29) | +2.22% | 4,473 | 0.29 | +7.551% | 100% |
| [.99,.995) | (-60,-30]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9930 | +0.67 (+0.70) | +0.67% | 520 | 1.19 | +0.565% | 0% |
| [.99,.995) | (-30,-10]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9928 | +0.69 (+0.72) | +0.69% | 818 | 0.68 | +1.013% | 40% |
| [.99,.995) | (-10,0]m | 6 (6) | 0 | 1.000 [0.610, 1.000] | 0.9907 | +0.89 (+0.93) | +0.90% | 1,768 | 0.29 | +3.103% | 100% |
| [.99,.995) | (0,+5]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 2,811 | 0.25 | +3.851% | 0% |
| [.995,.999) | (-60,-30]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9950 | +0.48 (+0.50) | +0.48% | 6 | 0.81 | +0.586% | 100% |
| [.995,.999) | (-30,-10]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9955 | +0.42 (+0.45) | +0.43% | 2,500 | 0.67 | +0.636% | 60% |
| [.995,.999) | (-10,0]m | 6 (6) | 0 | 1.000 [0.610, 1.000] | 0.9960 | +0.38 (+0.40) | +0.39% | 10,083 | 0.34 | +1.127% | 50% |
| [.999,1) | (-30,-10]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 1,936 | 0.48 | +0.199% | 67% |
| [.999,1) | (-10,0]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 18,979 | 0.30 | +0.322% | 25% |
| [.999,1) | (0,+5]m | 9 (9) | 0 | 1.000 [0.701, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 8,550 | 0.24 | +0.390% | 0% |
| [.999,1) | (+5m,close] | 9 (9) | 0 | 1.000 [0.701, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 3,647 | 0.15 | +0.630% | 0% |

#### fresh_dec10 — hockey

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9155 | +8.06 (+8.45) | +8.77% | 13,206 | 1.25 | +7.010% | 100% |
| [.90,.95) | (-30,-10]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9300 | +6.67 (+7.00) | +7.15% | 1,791 | 0.95 | +7.511% | 100% |
| [.95,.97) | (-60,-30]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9662 | +3.22 (+3.38) | +3.33% | 341 | 1.20 | +2.764% | 0% |
| [.95,.97) | (-30,-10]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9500 | +4.76 (+5.00) | +5.00% | 3,020 | 0.85 | +5.909% | 100% |
| [.97,.99) | (-60,-30]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9755 | +2.33 (+2.45) | +2.39% | 9,658 | 1.44 | +1.664% | 0% |
| [.97,.99) | (-30,-10]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9840 | +1.52 (+1.60) | +1.54% | 3,258 | 0.85 | +1.819% | 100% |
| [.99,.995) | (-30,-10]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 8,149 | 0.83 | +1.157% | 100% |
| [.99,.995) | (-10,0]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9922 | +0.74 (+0.78) | +0.74% | 9,767 | 0.57 | +1.293% | 50% |
| [.995,.999) | (-60,-30]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9960 | +0.38 (+0.40) | +0.38% | 2,289 | 1.94 | +0.196% | 0% |
| [.995,.999) | (-30,-10]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9980 | +0.19 (+0.20) | +0.19% | 2,728 | 0.91 | +0.210% | 33% |
| [.995,.999) | (-10,0]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9965 | +0.33 (+0.35) | +0.33% | 1,333 | 0.58 | +0.576% | 50% |
| [.999,1) | (-60,-30]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 5,083 | 1.70 | +0.056% | 100% |
| [.999,1) | (-30,-10]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 519 | 1.06 | +0.090% | 50% |
| [.999,1) | (-10,0]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 2,255 | 0.54 | +0.178% | 33% |
| [.999,1) | (0,+5]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 6,036 | 0.44 | +0.214% | 0% |
| [.999,1) | (+5m,close] | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 25,824 | 0.34 | +0.283% | 0% |

#### discovery — soccer

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 258 (258) | 22 | 0.915 [0.874, 0.943] | 0.9214 | -1.03 (-0.67) | -1.11% | 98,048 | 2.64 | -0.421% | 93% |
| [.90,.95) | (-30,-10]m | 324 (323) | 34 | 0.895 [0.857, 0.924] | 0.9166 | -2.53 (-2.15) | -2.75% | 138,337 | 2.27 | -1.212% | 93% |
| [.90,.95) | (-10,0]m | 473 (428) | 49 | 0.896 [0.866, 0.921] | 0.9143 | -2.18 (-1.78) | -2.37% | 142,363 | 2.09 | -1.136% | 92% |
| [.95,.97) | (-60,-30]m | 215 (215) | 11 | 0.949 [0.911, 0.971] | 0.9566 | -0.98 (-0.78) | -1.03% | 69,504 | 2.62 | -0.392% | 90% |
| [.95,.97) | (-30,-10]m | 273 (273) | 23 | 0.916 [0.877, 0.943] | 0.9564 | -4.28 (-4.07) | -4.46% | 71,788 | 2.34 | -1.903% | 95% |
| [.95,.97) | (-10,0]m | 391 (372) | 26 | 0.934 [0.904, 0.954] | 0.9551 | -2.38 (-2.16) | -2.48% | 69,993 | 2.06 | -1.206% | 92% |
| [.97,.99) | (-60,-30]m | 188 (188) | 6 | 0.968 [0.932, 0.985] | 0.9759 | -0.90 (-0.79) | -0.92% | 100,551 | 2.62 | -0.352% | 90% |
| [.97,.99) | (-30,-10]m | 329 (329) | 17 | 0.948 [0.919, 0.967] | 0.9763 | -2.92 (-2.80) | -2.98% | 162,555 | 2.30 | -1.298% | 89% |
| [.97,.99) | (-10,0]m | 391 (382) | 11 | 0.972 [0.950, 0.984] | 0.9761 | -0.54 (-0.42) | -0.55% | 83,096 | 2.04 | -0.268% | 92% |
| [.99,.995) | (-60,-30]m | 107 (107) | 1 | 0.991 [0.949, 0.998] | 0.9913 | -0.10 (-0.06) | -0.10% | 32,306 | 2.60 | -0.040% | 81% |
| [.99,.995) | (-30,-10]m | 267 (267) | 5 | 0.981 [0.957, 0.992] | 0.9909 | -1.01 (-0.96) | -1.01% | 46,390 | 2.24 | -0.453% | 75% |
| [.99,.995) | (-10,0]m | 440 (436) | 5 | 0.989 [0.974, 0.995] | 0.9905 | -0.23 (-0.19) | -0.24% | 36,282 | 2.04 | -0.116% | 64% |
| [.99,.995) | (0,+5]m | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 325 | 2.00 | +0.480% | 0% |
| [.99,.995) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 52 | 4.06 | +0.236% | 0% |
| [.995,.999) | (-60,-30]m | 77 (77) | 0 | 1.000 [0.952, 1.000] | 0.9966 | +0.33 (+0.34) | +0.33% | 15,305 | 2.59 | +0.126% | 91% |
| [.995,.999) | (-30,-10]m | 208 (208) | 2 | 0.990 [0.966, 0.997] | 0.9969 | -0.66 (-0.65) | -0.67% | 28,790 | 2.28 | -0.293% | 94% |
| [.995,.999) | (-10,0]m | 304 (304) | 2 | 0.993 [0.976, 0.998] | 0.9974 | -0.41 (-0.40) | -0.41% | 58,398 | 2.06 | -0.199% | 95% |
| [.995,.999) | (+5m,close] | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9982 | +0.17 (+0.18) | +0.17% | 1 | 0.34 | +0.504% | 50% |
| [.999,1) | (-60,-30]m | 36 (36) | 0 | 1.000 [0.904, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 27,198 | 2.60 | +0.037% | 92% |
| [.999,1) | (-30,-10]m | 149 (149) | 0 | 1.000 [0.975, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 34,758 | 2.26 | +0.042% | 91% |
| [.999,1) | (-10,0]m | 745 (745) | 0 | 1.000 [0.995, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 225,474 | 2.03 | +0.047% | 61% |
| [.999,1) | (0,+5]m | 534 (534) | 0 | 1.000 [0.993, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 113,581 | 1.97 | +0.048% | 0% |
| [.999,1) | (+5m,close] | 628 (628) | 0 | 1.000 [0.994, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 182,227 | 1.71 | +0.056% | 0% |

#### holdout — soccer

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 60 (60) | 7 | 0.883 [0.778, 0.942] | 0.9156 | -3.61 (-3.22) | -3.92% | 88,809 | 1.69 | -2.323% | 93% |
| [.90,.95) | (-30,-10]m | 77 (76) | 10 | 0.870 [0.777, 0.928] | 0.9161 | -4.98 (-4.60) | -5.41% | 70,422 | 1.17 | -4.618% | 88% |
| [.90,.95) | (-10,0]m | 117 (109) | 9 | 0.923 [0.860, 0.959] | 0.9120 | +0.71 (+1.11) | +0.78% | 143,501 | 1.00 | +0.780% | 90% |
| [.95,.97) | (-60,-30]m | 39 (39) | 5 | 0.872 [0.733, 0.944] | 0.9536 | -8.40 (-8.18) | -8.79% | 27,978 | 1.53 | -5.735% | 92% |
| [.95,.97) | (-30,-10]m | 76 (76) | 7 | 0.908 [0.822, 0.955] | 0.9562 | -5.04 (-4.83) | -5.26% | 45,511 | 1.34 | -3.914% | 95% |
| [.95,.97) | (-10,0]m | 94 (92) | 3 | 0.968 [0.910, 0.989] | 0.9543 | +1.16 (+1.38) | +1.22% | 45,076 | 0.77 | +1.575% | 93% |
| [.97,.99) | (-60,-30]m | 34 (34) | 0 | 1.000 [0.898, 1.000] | 0.9731 | +2.56 (+2.69) | +2.62% | 213,266 | 1.46 | +1.794% | 88% |
| [.97,.99) | (-30,-10]m | 85 (85) | 3 | 0.965 [0.901, 0.988] | 0.9747 | -1.13 (-1.00) | -1.16% | 93,559 | 1.30 | -0.891% | 96% |
| [.97,.99) | (-10,0]m | 105 (101) | 4 | 0.962 [0.906, 0.985] | 0.9750 | -1.43 (-1.31) | -1.47% | 74,841 | 0.75 | -1.966% | 92% |
| [.99,.995) | (-60,-30]m | 18 (18) | 0 | 1.000 [0.824, 1.000] | 0.9907 | +0.88 (+0.93) | +0.89% | 3,123 | 1.70 | +0.525% | 78% |
| [.99,.995) | (-30,-10]m | 59 (59) | 1 | 0.983 [0.910, 0.997] | 0.9906 | -0.81 (-0.76) | -0.81% | 33,378 | 1.27 | -0.638% | 81% |
| [.99,.995) | (-10,0]m | 102 (102) | 0 | 1.000 [0.964, 1.000] | 0.9906 | +0.89 (+0.94) | +0.90% | 30,881 | 0.83 | +1.085% | 53% |
| [.99,.995) | (0,+5]m | 9 (9) | 0 | 1.000 [0.701, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 1,177 | 0.99 | +0.973% | 0% |
| [.99,.995) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 6 | 0.86 | +1.119% | 0% |
| [.995,.999) | (-60,-30]m | 12 (12) | 0 | 1.000 [0.757, 1.000] | 0.9964 | +0.34 (+0.36) | +0.34% | 8,906 | 1.44 | +0.239% | 100% |
| [.995,.999) | (-30,-10]m | 44 (44) | 0 | 1.000 [0.920, 1.000] | 0.9971 | +0.28 (+0.29) | +0.28% | 20,491 | 1.19 | +0.235% | 93% |
| [.995,.999) | (-10,0]m | 71 (71) | 0 | 1.000 [0.949, 1.000] | 0.9974 | +0.25 (+0.26) | +0.25% | 32,923 | 1.01 | +0.246% | 96% |
| [.999,1) | (-60,-30]m | 7 (7) | 0 | 1.000 [0.646, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 626 | 1.56 | +0.061% | 71% |
| [.999,1) | (-30,-10]m | 33 (33) | 0 | 1.000 [0.896, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 19,121 | 1.11 | +0.086% | 85% |
| [.999,1) | (-10,0]m | 164 (164) | 0 | 1.000 [0.977, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 91,056 | 0.99 | +0.096% | 66% |
| [.999,1) | (0,+5]m | 111 (111) | 0 | 1.000 [0.967, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 113,283 | 0.69 | +0.137% | 0% |
| [.999,1) | (+5m,close] | 131 (131) | 0 | 1.000 [0.972, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 94,694 | 0.62 | +0.154% | 0% |

#### fresh_dec10 — soccer

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 30 (30) | 1 | 0.967 [0.833, 0.994] | 0.9217 | +4.13 (+4.49) | +4.47% | 43,278 | 2.63 | +1.702% | 87% |
| [.90,.95) | (-30,-10]m | 43 (42) | 1 | 0.977 [0.879, 0.996] | 0.9177 | +5.53 (+5.91) | +6.00% | 235,050 | 2.28 | +2.629% | 84% |
| [.90,.95) | (-10,0]m | 80 (76) | 4 | 0.950 [0.878, 0.980] | 0.9101 | +3.58 (+3.99) | +3.92% | 117,006 | 2.09 | +1.870% | 95% |
| [.95,.97) | (-60,-30]m | 31 (31) | 2 | 0.935 [0.793, 0.982] | 0.9570 | -2.36 (-2.15) | -2.46% | 30,010 | 2.69 | -0.916% | 87% |
| [.95,.97) | (-30,-10]m | 31 (31) | 0 | 1.000 [0.890, 1.000] | 0.9559 | +4.20 (+4.41) | +4.38% | 32,522 | 2.31 | +1.896% | 97% |
| [.95,.97) | (-10,0]m | 69 (69) | 0 | 1.000 [0.947, 1.000] | 0.9537 | +4.41 (+4.63) | +4.61% | 45,158 | 2.07 | +2.233% | 94% |
| [.97,.99) | (-60,-30]m | 29 (29) | 2 | 0.931 [0.780, 0.981] | 0.9774 | -4.74 (-4.63) | -4.85% | 102,835 | 2.70 | -1.792% | 93% |
| [.97,.99) | (-30,-10]m | 41 (41) | 1 | 0.976 [0.874, 0.996] | 0.9764 | -0.20 (-0.08) | -0.20% | 61,151 | 2.31 | -0.088% | 93% |
| [.97,.99) | (-10,0]m | 73 (73) | 0 | 1.000 [0.950, 1.000] | 0.9783 | +2.07 (+2.17) | +2.11% | 162,534 | 2.06 | +1.027% | 88% |
| [.99,.995) | (-60,-30]m | 25 (25) | 0 | 1.000 [0.867, 1.000] | 0.9913 | +0.82 (+0.87) | +0.83% | 31,384 | 2.65 | +0.313% | 72% |
| [.99,.995) | (-30,-10]m | 28 (28) | 0 | 1.000 [0.879, 1.000] | 0.9912 | +0.83 (+0.88) | +0.84% | 25,129 | 2.23 | +0.377% | 57% |
| [.99,.995) | (-10,0]m | 73 (73) | 0 | 1.000 [0.950, 1.000] | 0.9905 | +0.90 (+0.95) | +0.91% | 22,660 | 2.05 | +0.443% | 82% |
| [.99,.995) | (0,+5]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 95 | 1.13 | +0.846% | 0% |
| [.995,.999) | (-60,-30]m | 17 (17) | 0 | 1.000 [0.816, 1.000] | 0.9970 | +0.28 (+0.30) | +0.28% | 41,264 | 2.69 | +0.106% | 82% |
| [.995,.999) | (-30,-10]m | 28 (28) | 0 | 1.000 [0.879, 1.000] | 0.9970 | +0.29 (+0.30) | +0.29% | 6,333 | 2.30 | +0.126% | 93% |
| [.995,.999) | (-10,0]m | 45 (45) | 0 | 1.000 [0.921, 1.000] | 0.9974 | +0.25 (+0.26) | +0.25% | 14,144 | 2.05 | +0.121% | 96% |
| [.999,1) | (-60,-30]m | 12 (12) | 0 | 1.000 [0.757, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 5,828 | 2.59 | +0.037% | 100% |
| [.999,1) | (-30,-10]m | 27 (27) | 0 | 1.000 [0.875, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 11,917 | 2.31 | +0.041% | 81% |
| [.999,1) | (-10,0]m | 114 (114) | 0 | 1.000 [0.967, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 92,799 | 2.03 | +0.047% | 49% |
| [.999,1) | (0,+5]m | 87 (87) | 0 | 1.000 [0.958, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 59,290 | 1.98 | +0.048% | 0% |
| [.999,1) | (+5m,close] | 100 (100) | 0 | 1.000 [0.963, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 180,351 | 1.85 | +0.051% | 0% |

#### discovery — other

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 245 (245) | 14 | 0.943 [0.906, 0.966] | 0.9179 | +2.12 (+2.50) | +2.31% | 102,462 | 1.56 | +1.477% | 98% |
| [.90,.95) | (-30,-10]m | 298 (297) | 11 | 0.963 [0.935, 0.979] | 0.9195 | +3.99 (+4.36) | +4.32% | 123,980 | 1.10 | +3.915% | 90% |
| [.90,.95) | (-10,0]m | 238 (238) | 2 | 0.992 [0.970, 0.998] | 0.9214 | +6.66 (+7.02) | +7.20% | 82,439 | 0.85 | +8.502% | 86% |
| [.90,.95) | (0,+5]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9243 | +7.22 (+7.57) | +7.78% | 904 | 1.50 | +5.172% | 67% |
| [.90,.95) | (+5m,close] | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9254 | +7.12 (+7.46) | +7.66% | 517 | 2.03 | +3.769% | 90% |
| [.95,.97) | (-60,-30]m | 145 (145) | 5 | 0.966 [0.922, 0.985] | 0.9550 | +0.83 (+1.05) | +0.87% | 42,312 | 1.60 | +0.544% | 95% |
| [.95,.97) | (-30,-10]m | 208 (208) | 4 | 0.981 [0.952, 0.992] | 0.9555 | +2.32 (+2.53) | +2.42% | 51,429 | 1.08 | +2.248% | 92% |
| [.95,.97) | (-10,0]m | 229 (229) | 0 | 1.000 [0.984, 1.000] | 0.9570 | +4.09 (+4.30) | +4.27% | 50,778 | 0.83 | +5.142% | 83% |
| [.95,.97) | (0,+5]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9605 | +3.76 (+3.95) | +3.91% | 62 | 8.42 | +0.465% | 50% |
| [.95,.97) | (+5m,close] | 7 (7) | 0 | 1.000 [0.646, 1.000] | 0.9545 | +4.33 (+4.55) | +4.53% | 907 | 2.07 | +2.189% | 100% |
| [.97,.99) | (-60,-30]m | 119 (119) | 2 | 0.983 [0.941, 0.995] | 0.9775 | +0.46 (+0.57) | +0.47% | 26,945 | 1.61 | +0.293% | 90% |
| [.97,.99) | (-30,-10]m | 215 (215) | 3 | 0.986 [0.960, 0.995] | 0.9771 | +0.78 (+0.89) | +0.80% | 154,835 | 1.08 | +0.739% | 82% |
| [.97,.99) | (-10,0]m | 299 (299) | 0 | 1.000 [0.987, 1.000] | 0.9784 | +2.06 (+2.16) | +2.10% | 68,954 | 0.82 | +2.567% | 85% |
| [.97,.99) | (0,+5]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9848 | +1.45 (+1.52) | +1.47% | 2,281 | 2.01 | +0.729% | 40% |
| [.97,.99) | (+5m,close] | 9 (9) | 0 | 1.000 [0.701, 1.000] | 0.9796 | +1.94 (+2.04) | +1.98% | 377 | 2.03 | +0.977% | 89% |
| [.99,.995) | (-60,-30]m | 33 (33) | 1 | 0.970 [0.847, 0.995] | 0.9911 | -2.18 (-2.14) | -2.20% | 2,916 | 1.47 | -1.500% | 91% |
| [.99,.995) | (-30,-10]m | 73 (73) | 1 | 0.986 [0.926, 0.998] | 0.9910 | -0.51 (-0.47) | -0.52% | 10,068 | 0.94 | -0.550% | 82% |
| [.99,.995) | (-10,0]m | 254 (254) | 0 | 1.000 [0.985, 1.000] | 0.9907 | +0.88 (+0.93) | +0.89% | 44,577 | 0.77 | +1.155% | 75% |
| [.99,.995) | (0,+5]m | 94 (94) | 0 | 1.000 [0.961, 1.000] | 0.9901 | +0.94 (+0.99) | +0.95% | 12,712 | 0.75 | +1.270% | 2% |
| [.99,.995) | (+5m,close] | 40 (40) | 0 | 1.000 [0.912, 1.000] | 0.9914 | +0.82 (+0.86) | +0.82% | 6,349 | 1.00 | +0.824% | 35% |
| [.995,.999) | (-60,-30]m | 14 (14) | 0 | 1.000 [0.785, 1.000] | 0.9971 | +0.28 (+0.29) | +0.28% | 3,516 | 1.23 | +0.226% | 64% |
| [.995,.999) | (-30,-10]m | 25 (25) | 0 | 1.000 [0.867, 1.000] | 0.9969 | +0.30 (+0.31) | +0.30% | 73,867 | 0.77 | +0.387% | 68% |
| [.995,.999) | (-10,0]m | 119 (119) | 0 | 1.000 [0.969, 1.000] | 0.9978 | +0.21 (+0.22) | +0.21% | 60,648 | 0.69 | +0.303% | 79% |
| [.995,.999) | (0,+5]m | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9979 | +0.20 (+0.21) | +0.20% | 7,232 | 1.24 | +0.160% | 80% |
| [.995,.999) | (+5m,close] | 17 (17) | 0 | 1.000 [0.816, 1.000] | 0.9974 | +0.25 (+0.26) | +0.25% | 20,585 | 0.87 | +0.288% | 53% |
| [.999,1) | (-60,-30]m | 12 (12) | 0 | 1.000 [0.757, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 5,895 | 1.66 | +0.057% | 67% |
| [.999,1) | (-30,-10]m | 26 (26) | 0 | 1.000 [0.871, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 58,864 | 0.85 | +0.112% | 58% |
| [.999,1) | (-10,0]m | 262 (262) | 0 | 1.000 [0.986, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 148,726 | 0.72 | +0.132% | 54% |
| [.999,1) | (0,+5]m | 446 (446) | 0 | 1.000 [0.991, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 255,879 | 0.70 | +0.137% | 1% |
| [.999,1) | (+5m,close] | 468 (468) | 0 | 1.000 [0.992, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 177,008 | 0.57 | +0.168% | 3% |

#### holdout — other

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 160 (160) | 10 | 0.938 [0.889, 0.966] | 0.9182 | +1.56 (+1.93) | +1.69% | 83,109 | 1.69 | +1.000% | 91% |
| [.90,.95) | (-30,-10]m | 166 (166) | 5 | 0.970 [0.931, 0.987] | 0.9208 | +4.54 (+4.90) | +4.91% | 123,918 | 1.26 | +3.911% | 93% |
| [.90,.95) | (-10,0]m | 158 (157) | 2 | 0.987 [0.955, 0.997] | 0.9236 | +6.02 (+6.37) | +6.49% | 148,703 | 0.98 | +6.598% | 85% |
| [.95,.97) | (-60,-30]m | 85 (85) | 4 | 0.953 [0.885, 0.982] | 0.9560 | -0.52 (-0.31) | -0.54% | 43,958 | 1.68 | -0.321% | 93% |
| [.95,.97) | (-30,-10]m | 130 (130) | 2 | 0.985 [0.946, 0.996] | 0.9564 | +2.61 (+2.82) | +2.72% | 87,425 | 1.28 | +2.120% | 92% |
| [.95,.97) | (-10,0]m | 136 (136) | 1 | 0.993 [0.960, 0.999] | 0.9574 | +3.32 (+3.52) | +3.46% | 60,335 | 0.98 | +3.528% | 87% |
| [.95,.97) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9600 | +3.81 (+4.00) | +3.96% | 0 | 0.94 | +4.206% | 0% |
| [.97,.99) | (-60,-30]m | 70 (70) | 2 | 0.971 [0.902, 0.992] | 0.9756 | -0.53 (-0.41) | -0.55% | 27,763 | 1.65 | -0.330% | 94% |
| [.97,.99) | (-30,-10]m | 101 (101) | 1 | 0.990 [0.946, 0.998] | 0.9765 | +1.24 (+1.36) | +1.27% | 46,260 | 1.27 | +1.000% | 93% |
| [.97,.99) | (-10,0]m | 170 (170) | 1 | 0.994 [0.967, 0.999] | 0.9782 | +1.48 (+1.59) | +1.51% | 89,196 | 1.00 | +1.518% | 79% |
| [.97,.99) | (0,+5]m | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9853 | +1.39 (+1.47) | +1.41% | 17,894 | 0.77 | +1.831% | 0% |
| [.97,.99) | (+5m,close] | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 1 | 1.01 | +0.950% | 100% |
| [.99,.995) | (-60,-30]m | 13 (13) | 0 | 1.000 [0.772, 1.000] | 0.9907 | +0.88 (+0.93) | +0.89% | 2,747 | 1.82 | +0.490% | 100% |
| [.99,.995) | (-30,-10]m | 29 (29) | 0 | 1.000 [0.883, 1.000] | 0.9907 | +0.88 (+0.93) | +0.89% | 9,450 | 1.08 | +0.821% | 76% |
| [.99,.995) | (-10,0]m | 166 (166) | 0 | 1.000 [0.977, 1.000] | 0.9906 | +0.89 (+0.94) | +0.90% | 65,109 | 0.95 | +0.945% | 70% |
| [.99,.995) | (0,+5]m | 60 (60) | 0 | 1.000 [0.940, 1.000] | 0.9902 | +0.93 (+0.98) | +0.94% | 26,634 | 0.87 | +1.083% | 0% |
| [.99,.995) | (+5m,close] | 19 (19) | 0 | 1.000 [0.832, 1.000] | 0.9909 | +0.86 (+0.91) | +0.87% | 11,807 | 0.82 | +1.054% | 11% |
| [.995,.999) | (-60,-30]m | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9966 | +0.32 (+0.34) | +0.32% | 14,744 | 2.37 | +0.137% | 80% |
| [.995,.999) | (-30,-10]m | 9 (9) | 1 | 0.889 [0.565, 0.980] | 0.9976 | -10.88 (-10.87) | -10.91% | 9,877 | 1.17 | -9.342% | 78% |
| [.995,.999) | (-10,0]m | 76 (76) | 0 | 1.000 [0.952, 1.000] | 0.9977 | +0.22 (+0.23) | +0.22% | 32,121 | 0.99 | +0.219% | 76% |
| [.995,.999) | (0,+5]m | 13 (13) | 0 | 1.000 [0.772, 1.000] | 0.9979 | +0.20 (+0.21) | +0.20% | 14,502 | 1.00 | +0.205% | 69% |
| [.995,.999) | (+5m,close] | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9968 | +0.30 (+0.32) | +0.30% | 17,745 | 0.76 | +0.399% | 40% |
| [.999,1) | (-60,-30]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 8,325 | 1.08 | +0.088% | 12% |
| [.999,1) | (-30,-10]m | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 21,183 | 1.31 | +0.073% | 10% |
| [.999,1) | (-10,0]m | 221 (221) | 0 | 1.000 [0.983, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 58,595 | 0.94 | +0.102% | 52% |
| [.999,1) | (0,+5]m | 297 (297) | 0 | 1.000 [0.987, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 693,220 | 0.88 | +0.108% | 3% |
| [.999,1) | (+5m,close] | 281 (281) | 0 | 1.000 [0.987, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 645,113 | 0.72 | +0.132% | 1% |

#### fresh_dec10 — other

| band | Δ vs finish | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | (-60,-30]m | 60 (60) | 6 | 0.900 [0.799, 0.953] | 0.9181 | -2.18 (-1.81) | -2.37% | 172,434 | 1.80 | -1.314% | 93% |
| [.90,.95) | (-30,-10]m | 66 (66) | 1 | 0.985 [0.919, 0.997] | 0.9208 | +6.04 (+6.40) | +6.53% | 107,038 | 1.19 | +5.472% | 94% |
| [.90,.95) | (-10,0]m | 70 (70) | 0 | 1.000 [0.948, 1.000] | 0.9219 | +7.45 (+7.81) | +8.05% | 156,454 | 0.98 | +8.200% | 81% |
| [.90,.95) | (0,+5]m | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9051 | +9.06 (+9.49) | +9.96% | 159 | 0.59 | +16.790% | 100% |
| [.95,.97) | (-60,-30]m | 36 (36) | 1 | 0.972 [0.858, 0.995] | 0.9568 | +1.34 (+1.54) | +1.39% | 18,894 | 1.74 | +0.800% | 94% |
| [.95,.97) | (-30,-10]m | 51 (51) | 0 | 1.000 [0.930, 1.000] | 0.9578 | +4.02 (+4.22) | +4.18% | 38,699 | 1.25 | +3.351% | 90% |
| [.95,.97) | (-10,0]m | 68 (68) | 1 | 0.985 [0.921, 0.997] | 0.9573 | +2.59 (+2.80) | +2.70% | 42,969 | 0.98 | +2.754% | 93% |
| [.97,.99) | (-60,-30]m | 25 (25) | 1 | 0.960 [0.805, 0.993] | 0.9785 | -1.96 (-1.85) | -2.00% | 16,484 | 1.73 | -1.155% | 96% |
| [.97,.99) | (-30,-10]m | 53 (53) | 1 | 0.981 [0.901, 0.997] | 0.9791 | +0.10 (+0.20) | +0.10% | 24,208 | 1.18 | +0.087% | 96% |
| [.97,.99) | (-10,0]m | 80 (80) | 0 | 1.000 [0.954, 1.000] | 0.9784 | +2.06 (+2.16) | +2.10% | 106,840 | 1.04 | +2.029% | 80% |
| [.99,.995) | (-60,-30]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 490 | 1.50 | +0.638% | 88% |
| [.99,.995) | (-30,-10]m | 25 (25) | 0 | 1.000 [0.867, 1.000] | 0.9904 | +0.92 (+0.96) | +0.92% | 5,482 | 1.16 | +0.795% | 100% |
| [.99,.995) | (-10,0]m | 85 (85) | 0 | 1.000 [0.957, 1.000] | 0.9906 | +0.89 (+0.94) | +0.90% | 30,173 | 0.92 | +0.976% | 82% |
| [.99,.995) | (0,+5]m | 23 (23) | 0 | 1.000 [0.857, 1.000] | 0.9905 | +0.90 (+0.95) | +0.91% | 12,407 | 0.88 | +1.037% | 0% |
| [.99,.995) | (+5m,close] | 7 (7) | 0 | 1.000 [0.646, 1.000] | 0.9911 | +0.85 (+0.89) | +0.85% | 1,974 | 0.84 | +1.010% | 0% |
| [.995,.999) | (-30,-10]m | 4 (4) | 0 | 1.000 [0.510, 1.000] | 0.9964 | +0.34 (+0.36) | +0.34% | 442 | 1.43 | +0.240% | 75% |
| [.995,.999) | (-10,0]m | 39 (39) | 0 | 1.000 [0.910, 1.000] | 0.9981 | +0.18 (+0.19) | +0.18% | 16,724 | 1.02 | +0.176% | 90% |
| [.995,.999) | (0,+5]m | 8 (8) | 0 | 1.000 [0.676, 1.000] | 0.9980 | +0.19 (+0.20) | +0.19% | 6,413 | 1.17 | +0.167% | 88% |
| [.995,.999) | (+5m,close] | 6 (6) | 0 | 1.000 [0.610, 1.000] | 0.9980 | +0.19 (+0.20) | +0.19% | 32,210 | 0.71 | +0.268% | 67% |
| [.999,1) | (-60,-30]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 2,039 | 2.94 | +0.032% | 0% |
| [.999,1) | (-30,-10]m | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 1,086 | 2.41 | +0.039% | 0% |
| [.999,1) | (-10,0]m | 110 (110) | 0 | 1.000 [0.966, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 38,162 | 0.89 | +0.107% | 34% |
| [.999,1) | (0,+5]m | 136 (136) | 0 | 1.000 [0.973, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 313,811 | 0.93 | +0.102% | 2% |
| [.999,1) | (+5m,close] | 120 (120) | 0 | 1.000 [0.969, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 317,682 | 0.73 | +0.130% | 2% |

#### discovery — hockey — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 11 (11) | 1 | 0.909 [0.623, 0.984] | 0.9210 | -1.55 (-1.19) | -1.68% | 167 | 2.52 | -0.665% | 91% |
| [.95,.97) | 15 (15) | 1 | 0.933 [0.702, 0.988] | 0.9605 | -2.91 (-2.72) | -3.02% | 264 | 2.13 | -1.422% | 93% |
| [.97,.99) | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9751 | +2.37 (+2.49) | +2.43% | 92 | 2.10 | +1.159% | 90% |
| [.99,.995) | 12 (12) | 0 | 1.000 [0.757, 1.000] | 0.9906 | +0.89 (+0.94) | +0.90% | 156 | 2.20 | +0.408% | 33% |
| [.995,.999) | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9970 | +0.29 (+0.30) | +0.29% | 16 | 1.85 | +0.155% | 33% |
| [.999,1) | 58 (58) | 0 | 1.000 [0.938, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 2,378 | 2.06 | +0.046% | 9% |

#### holdout — hockey — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 6 (6) | 0 | 1.000 [0.610, 1.000] | 0.9241 | +7.24 (+7.59) | +7.80% | 14 | 3.83 | +2.039% | 100% |
| [.95,.97) | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9500 | +4.76 (+5.00) | +5.00% | 19 | 2.71 | +1.846% | 100% |
| [.97,.99) | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9777 | +2.12 (+2.23) | +2.17% | 29 | 2.73 | +0.796% | 100% |
| [.99,.995) | 3 (3) | 0 | 1.000 [0.438, 1.000] | 0.9925 | +0.71 (+0.75) | +0.72% | 167 | 2.47 | +0.289% | 33% |
| [.995,.999) | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 3 | 2.07 | +0.046% | 100% |
| [.999,1) | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 275 | 2.43 | +0.039% | 0% |

#### fresh_dec10 — hockey — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 6 (5) | 1 | 0.833 [0.436, 0.970] | 0.9149 | -8.54 (-8.15) | -9.30% | 295 | 2.90 | -3.210% | 83% |
| [.95,.97) | 1 (1) | 0 | 1.000 [0.207, 1.000] | 0.9600 | +3.81 (+4.00) | +3.96% | 10 | 2.80 | +1.412% | 100% |
| [.97,.99) | 2 (2) | 0 | 1.000 [0.342, 1.000] | 0.9812 | +1.78 (+1.88) | +1.82% | 16 | 2.64 | +0.689% | 100% |
| [.99,.995) | 4 (4) | 0 | 1.000 [0.510, 1.000] | 0.9900 | +0.95 (+1.00) | +0.96% | 308 | 2.64 | +0.364% | 100% |
| [.999,1) | 5 (5) | 0 | 1.000 [0.566, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 435 | 2.30 | +0.041% | 0% |

#### discovery — soccer — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 551 (512) | 51 | 0.907 [0.880, 0.929] | 0.9162 | -1.26 (-0.88) | -1.37% | 75,709 | 2.33 | -0.587% | 95% |
| [.95,.97) | 414 (407) | 17 | 0.959 [0.935, 0.974] | 0.9566 | +0.03 (+0.23) | +0.03% | 31,066 | 2.31 | +0.012% | 97% |
| [.97,.99) | 309 (305) | 7 | 0.977 [0.954, 0.989] | 0.9768 | -0.06 (+0.06) | -0.06% | 42,328 | 2.28 | -0.026% | 92% |
| [.99,.995) | 311 (309) | 3 | 0.990 [0.972, 0.997] | 0.9907 | -0.08 (-0.03) | -0.08% | 16,444 | 2.15 | -0.037% | 60% |
| [.995,.999) | 203 (202) | 1 | 0.995 [0.973, 0.999] | 0.9971 | -0.21 (-0.20) | -0.21% | 33,975 | 2.12 | -0.101% | 97% |
| [.999,1) | 714 (714) | 0 | 1.000 [0.995, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 138,293 | 2.04 | +0.047% | 71% |

#### holdout — soccer — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 80 (78) | 5 | 0.938 [0.862, 0.973] | 0.9169 | +1.68 (+2.06) | +1.83% | 50,343 | 1.96 | +0.932% | 96% |
| [.95,.97) | 67 (65) | 2 | 0.970 [0.898, 0.992] | 0.9568 | +1.12 (+1.33) | +1.17% | 22,843 | 1.64 | +0.714% | 94% |
| [.97,.99) | 49 (49) | 0 | 1.000 [0.927, 1.000] | 0.9755 | +2.33 (+2.45) | +2.39% | 31,814 | 1.74 | +1.370% | 88% |
| [.99,.995) | 48 (48) | 0 | 1.000 [0.926, 1.000] | 0.9904 | +0.91 (+0.96) | +0.92% | 26,745 | 1.36 | +0.674% | 60% |
| [.995,.999) | 43 (43) | 0 | 1.000 [0.918, 1.000] | 0.9970 | +0.28 (+0.30) | +0.28% | 15,421 | 1.23 | +0.232% | 98% |
| [.999,1) | 126 (126) | 0 | 1.000 [0.970, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 100,680 | 1.07 | +0.089% | 78% |

#### fresh_dec10 — soccer — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 17 (16) | 1 | 0.941 [0.730, 0.990] | 0.9179 | +1.96 (+2.33) | +2.12% | 6,562 | 1.81 | +1.171% | 100% |
| [.95,.97) | 14 (14) | 0 | 1.000 [0.785, 1.000] | 0.9550 | +4.29 (+4.50) | +4.48% | 26,900 | 2.01 | +2.233% | 79% |
| [.97,.99) | 13 (13) | 0 | 1.000 [0.772, 1.000] | 0.9751 | +2.37 (+2.49) | +2.42% | 2,991 | 1.69 | +1.434% | 100% |
| [.99,.995) | 11 (11) | 0 | 1.000 [0.741, 1.000] | 0.9907 | +0.89 (+0.93) | +0.89% | 3,117 | 1.96 | +0.455% | 82% |
| [.995,.999) | 10 (10) | 0 | 1.000 [0.722, 1.000] | 0.9964 | +0.34 (+0.36) | +0.34% | 10,966 | 1.61 | +0.212% | 100% |
| [.999,1) | 21 (21) | 0 | 1.000 [0.845, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 14,679 | 1.30 | +0.073% | 71% |

#### discovery — other — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 540 (508) | 42 | 0.922 [0.897, 0.942] | 0.9143 | +0.40 (+0.79) | +0.44% | 308,842 | 4.29 | +0.103% | 97% |
| [.95,.97) | 473 (459) | 23 | 0.951 [0.928, 0.967] | 0.9566 | -0.73 (-0.52) | -0.76% | 131,633 | 4.10 | -0.186% | 95% |
| [.97,.99) | 510 (504) | 11 | 0.978 [0.962, 0.988] | 0.9771 | +0.02 (+0.14) | +0.02% | 204,890 | 3.68 | +0.006% | 95% |
| [.99,.995) | 523 (520) | 6 | 0.989 [0.975, 0.995] | 0.9905 | -0.24 (-0.20) | -0.25% | 148,183 | 3.16 | -0.078% | 70% |
| [.995,.999) | 273 (273) | 0 | 1.000 [0.986, 1.000] | 0.9973 | +0.26 (+0.27) | +0.26% | 196,707 | 3.23 | +0.081% | 79% |
| [.999,1) | 628 (628) | 0 | 1.000 [0.994, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 2,425,921 | 3.04 | +0.031% | 33% |

#### holdout — other — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 155 (145) | 11 | 0.929 [0.877, 0.960] | 0.9156 | +0.96 (+1.35) | +1.05% | 63,551 | 4.38 | +0.239% | 97% |
| [.95,.97) | 140 (137) | 5 | 0.964 [0.919, 0.985] | 0.9557 | +0.65 (+0.86) | +0.68% | 31,826 | 4.20 | +0.161% | 95% |
| [.97,.99) | 141 (141) | 0 | 1.000 [0.973, 1.000] | 0.9757 | +2.31 (+2.43) | +2.37% | 43,350 | 4.14 | +0.571% | 95% |
| [.99,.995) | 159 (159) | 0 | 1.000 [0.976, 1.000] | 0.9903 | +0.92 (+0.97) | +0.93% | 38,028 | 3.00 | +0.309% | 79% |
| [.995,.999) | 84 (84) | 0 | 1.000 [0.956, 1.000] | 0.9972 | +0.27 (+0.28) | +0.27% | 58,798 | 3.10 | +0.086% | 71% |
| [.999,1) | 161 (161) | 0 | 1.000 [0.977, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 497,892 | 2.92 | +0.033% | 33% |

#### fresh_dec10 — other — end unknown (last 6 h before close)

| band | n (mkts) | losses | win rate y [95% CI] | p̄ | edge/share taker (maker) ¢ | ROI taker | print $/day | median hold h | ROI/locked h | taker-BUY entries |
|---|---|---|---|---|---|---|---|---|---|---|
| [.90,.95) | 71 (67) | 5 | 0.930 [0.846, 0.970] | 0.9127 | +1.29 (+1.69) | +1.41% | 218,062 | 3.58 | +0.394% | 93% |
| [.95,.97) | 68 (67) | 1 | 0.985 [0.921, 0.997] | 0.9553 | +2.78 (+3.00) | +2.91% | 53,110 | 3.38 | +0.862% | 96% |
| [.97,.99) | 81 (81) | 0 | 1.000 [0.955, 1.000] | 0.9776 | +2.13 (+2.24) | +2.18% | 155,797 | 3.08 | +0.706% | 98% |
| [.99,.995) | 79 (79) | 0 | 1.000 [0.954, 1.000] | 0.9904 | +0.91 (+0.96) | +0.92% | 56,873 | 2.58 | +0.356% | 70% |
| [.995,.999) | 40 (40) | 0 | 1.000 [0.912, 1.000] | 0.9972 | +0.27 (+0.28) | +0.27% | 107,521 | 2.61 | +0.102% | 72% |
| [.999,1) | 169 (169) | 0 | 1.000 [0.978, 1.000] | 0.9990 | +0.10 (+0.10) | +0.10% | 1,898,122 | 2.17 | +0.044% | 63% |
