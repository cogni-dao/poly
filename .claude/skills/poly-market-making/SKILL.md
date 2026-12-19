---
name: poly-market-making
description: "Top-0.1% Polymarket binary-pair sports market-making operating manual and vetted configs (`poly.market-maker.two-sided`). Load when configuring, tuning, hardening, or scaling the market maker (`cbc751e0` canary or `2aa53f4c` production), debugging pair-cost overpays or one-sided inventory decay, adjusting `market-ranker` universe gates, or interpreting `cancel-latency-read` / `maker-quant-health-read` / `v0-vs-v1-compare` evidence. Always ground live contract fields in `poly-market-data` and `market-maker-pricing-engine`."
---

# Poly Market-Making Operating Manual

You own profitable, risk-bounded execution of `poly.market-maker.two-sided` on $0-fee Polymarket binary sports markets (`A + B = $1.00`). Every empirical figure below is grounded in the 48h `production` (`2aa53f4c`) P000 loss forensics (`350` BUY fills across `60` markets, `$805.46` deployed) plus [`market-maker-pricing-engine`](https://poly.cognidao.org/knowledge/market-maker-pricing-engine), [`market-maker-entry-policy`](https://poly.cognidao.org/knowledge/market-maker-entry-policy), and [`poly-runtime-budgets`](https://poly.cognidao.org/knowledge/poly-runtime-budgets).

> **Hub & operator-node boundary:** Keep code, schemas, ranker gates, and tests in `cogni-dao/poly`; never store live credentials/raw PKs, patch Argo/pods from this repo, or claim `deployVerified: true` without observed post-flight proof on the exact `/version.buildSha`. Where P000 hardening rules below supersede older `v1` defaults (`h = 1c` at `<=2s`, `realizedLegCap` withdrawn, `market-ranker/v0`), update the hub atoms (`market-maker-pricing-engine`, `market-maker-entry-policy`) through a reviewed knowledge contribution so hub and skill stay aligned.

## 1. Core Market-Making Physics ($0-Fee Binary Outcome Pairs)

1. **Binary pair payoff & zero-fee edge:** Sports maker fills incur `$0.00` fees (`350/350` BUY fills, `taker: 0` in the 48h `2aa53f4c` audit). Every matched share of `A + B` settles for `$1.00`, so matched gross profit is `(1.00 - pairCost) * matchedShares`.
2. **Why `1c` offset (`pairSum: 0.99`) loses to adverse selection:** Non-self `/v2/trades` markouts show persistent toxic flow against passive `1c`-offset (`0.5c–1.0c` edge) bids:
   - **48h markouts (`350` fills):** `-1.23c/sh` first trade `<=15s` (`n=108`), `-1.66c/sh` at `+15s` (`n=142`), `-1.46c/sh` at `+30s` (`n=134`; `-1.81c` on two-sided markets), `-1.02c/sh` at `+60s` (`n=112`).
   - **Non-repeat fills (`>30s` gap) still bled `-1.50c/sh` at `+30s` (`n=112`, 48h) and `-1.22c/sh` in the 24h halt cohort** — exceeding `pairSum: 0.99`'s maximum `1c` edge even with zero execution bugs.
3. **Matched profit vs. unmatched carry & pair overpay (48h `2aa53f4c` forensics):**
   - **48h total (`60` markets, `$805.46`):** Matched pairs (`584.93` shares, `0.9779` weighted VWAP) earned **`+$12.95`** (`+$24.33` edge / `-$11.37` overpay), while unmatched directional inventory (`799.53` shares, `$233.48` cost = `29.0%` of capital) lost **`-$21.16`**, wiping out `100%` of spread profits (net `-$8.21`, `-1.02%` ROI; `16` purely one-sided markets lost `-$7.87` / `-17.1%` ROI).
   - **24h halt window (`24` markets, `$304.80`, `-$11.01` / `-3.61%` ROI):** **`-$6.67` (`60.6%`)** came from unmatched inventory (`8` one-sided `-$3.76` + `16` two-sided residual `-$2.90`) and **`-$4.34` (`39.4%`)** came from matched overpays (`weightedPairCost = $1.0213`; `7` pairs at `1.0033–1.1766` lost `-$7.26` vs. `+$2.91` on `9` good pairs).
   - **Swing-chase & oscillation traps:** With `realizedLegCap = false`, game swings buy Leg A when A leads and Leg B when B leads, locking in `$1.14–$1.18` pair costs (`ahl-ham-abb` `1.1766` / `-$6.06`, `cbb-gardwb-wake-spread` `1.1583`, `ukr1-obo-epi-total` `1.1533`, `cfb-ntx-buf-spread` `1.1421` / `-$4.48`).

## 2. Five Non-Negotiable Safety & Profit Invariants

### Invariant 1 — Adverse Selection & Velocity Defense
- **Cancel-latency prerequisite (`cancelP95Ms <= 2_000`):** Never run live quoting with broken or unmeasured cancel latency. Pre-`#505` (`cf61b745`) suffered `94.5%` (`1,069/1,131`) `not_canceled` loops across `31` orders (`395` `cancel_unresolved`, `366` `evaluation_failed`; confirmed cancel p95 `128ms`, `not_canceled` p95 `266ms`), blinding telemetry (`cancel_p95_ms: null`). `#505` (`0890d361`, [`story.5041`](https://poly.cognidao.org/work/items/story.5041)) isolates the quote path (projected `~130–270ms` cancel p95 in `p000` forensics); verify live `cancelP95Ms <= 2_000` with `scripts/quant/cancel-latency-read.ts` before enabling.
- **Minimum 2c half-spread buffer (`minHalfSpreadCents >= 2`, `pairSum <= 0.96`):** Require at least `>= 4c` pair edge (`>= 2c` per leg below fair) to clear `-1.22c` to `-1.50c` non-repeat 30s adverse selection. **Do not** let `v1` Rule 2 revert `h` back to `1c` when `cancelP95Ms <= 2_000`.
- **Filled-leg pause (`filledLegPauseMs >= 30_000`):** Withhold a filled token for at least `30s` to eliminate rapid chase-down sweeps (48h `<=30s` repeat fills lost `-$6.68` / `-13.2%` ROI; 24h lost `-$3.08` / `-29.5%` ROI, including `4` `nba-nop-sac` fills in `43s` losing `-$4.65` at `m30 = -11c`).
- **Velocity & quote-hold hygiene:** Set `velocityPauseCents = 3` (pause quoting on rapid `>= 3c` jump spikes over the `30s` / `5s` fair-velocity window so scoring runs do not clip stale reopened legs) and `requoteTicks = 2` paired with the 5s median fair and eager `staleOwnedBids` tick check.

### Invariant 2 — No Martingale Tail Blowups
- **Core-odds band (`0.20 <= fair <= 0.80`):** Set `minFairPrice: 0.20` and `maxFairPrice: 0.80`. In the 24h cohort, `<0.15` longshots lost **`-44.6%` ROI** (`-$4.12` on `$9.25`) and `0.15–0.30` lost **`-34.3%` ROI** (`-$1.70` on `$4.97`). Across 48h, `>0.85` deployed `$175.50` (`21` fills, `-$5.77` / `-3.3%` ROI; 24h `$69.86` / `7` fills) because quoting `<0.20` triggered `floorShares = ceil($1 / price)` up to `13–20` shares on **both** outcomes (`15` shares @ `0.07` forced `15` opposite-leg shares @ `0.92` = `$13.80` single quote, dumping `$36.73` into `cfb-ntx-buf`).
- **No `2 * floorSize` `inventoryCap` inflation:** Never dynamically expand `inventoryCapShares` to `max(cap, 2 * commonSize)` (`plan.ts:807`), which inflated caps to `26–40` shares on falling knives (`isp-ker-pun-total` `0.47 -> 0.08`, `-$8.14`).
- **Strict `>=` on `inventoryCapShares`:** Check `unmatched >= inventoryCapShares` (not strict `>`), preventing the `10 > 10 === false` bypass that added 3rd-lot `15`-share exposure (`ahl-ham-abb`).

### Invariant 3 — Smart Capital & Balanced 2-Sided Hedging (Do Not Hamstring Accumulation)
- **Minimum `liveSlots >= 2`:** Keep at least `2` concurrent live slots active during canary and production validation so sample size accumulates across independent games simultaneously rather than bottlenecking on `1` market at a time.
- **Never strand one-sided legs behind `marketCapUsd`:** Exempt risk-reducing light-leg hedges (`plannedShares <= unmatchedShares`) up to a `2 * marketCapUsd` hard ceiling. Blocking a light-leg hedge with `market_cap` turns a fillable two-sided pair into an unhedged `-17.1%` ROI directional bet.
- **Cap directional carry (`maxUnhedgedCostUsd`):** Bound unmatched single-leg exposure (e.g., `$15` canary / `$25` prod) so stalled Leg-B fills cannot accumulate `29%` of capital into unhedged drift (`-$21.16` over 48h).
- **Bound hedge chases (`maxHedgePairSum <= 1.01`):** Replace unbounded `realizedLegCap = false` with an explicit `maxHedgePairSum <= 1.01` hedge cap (`realizedLegCap` vs. the sunk-cost trap): allow controlled `<= 1.01` hedges to neutralize directional risk instead of stranding at `0`, while refusing `1.06–1.30` swing overpays.

### Invariant 4 — Selective Liquid Universe Admission (`market-ranker/v1`)
`market-ranker/v0` (now `app/src/features/algorithms/selectors/market-ranker/rules/rank-markets.ts`) had zero liquidity floor and scored unmeasured sports `-1` without blocking them, letting `$134`-liquidity `ahl-ham-abb` (`-$6.06`), `isp` (`-$23.44`), `ukr1` (`-$12.68`), and `$28–$89` `setkameua` onto the slate. Enforce `market-ranker/v1` admission gates:
- **Minimum depth & flow:** `liquidityUsd >= $3,000`, `volumeUsd >= $5,000`, `spreadCents <= 4`.
- **Sport & market-type gating:** Focus on major liquid sports (`soccer`, `nba`, plus liquid `nhl` / `nfl` / `mlb` / `cbb` moneylines; `soccer:moneyline` `+6.43c` and `soccer:spreads` `+5.20c` lead RN1 pair priors). Exclude thin/minor venues (`ahl`, `setkameua`, `isp`, `ukr1`, `itf`, `atp`, `esports`) and cut bleeding `totals` and `spreads` outside vetted soccer (`48h` excl. `egy1` lost `-$15.95` / `-18.4%` ROI across all `totals` and `-$15.09` / `-11.1%` ROI across `spreads`). Note: `nhl` (`-$12.98` / `-15.1%` ROI) and `cbb` (`-$1.95` matched P&L, `wPair = 1.0238`) require `market-ranker/v1`'s depth, spread `<= 4c`, and moneyline-only filters before live admission.
- **Elapsed-clock cutoff (`<= 75m`):** Cut off new entries past `75m` elapsed game time (`60–120m` lost `-$22.27` / `-8.3%` ROI at `m30 = -1.98c`; `>120m` lost `-$7.03` / `-29.3%` ROI at `m30 = -2.20c`).

### Invariant 5 — Concurrent Risk & Calibration Discipline
- **Dynamic per-slot headroom against `maxOpenCostUsd`:** Bound each active/admitted market's `marketCapUsd` by remaining `maxOpenCostUsd` headroom (preventing `8` concurrent `$100` slots from overshooting `$100` `maxOpenCostUsd` to `$253.78`).
- **`60s` risk polling (`lane.ts` + `risk.ts`):** `readRisk()` evaluates `lossBudgetUsd`, `nightLossStopUsd` (noon-to-noon UTC), and `maxOpenCostUsd` on every `60s` lane scan (`RISK_READING_LOG_EVERY_MS` throttles info logs to `10m`, never delaying halts).
- **Mandatory calibration & validation gates:** Every config/digest change requires:
  1. `/validate-candidate` against exact `/version.buildSha` on `https://poly-test.cognidao.org` (`candidate-a`).
  2. `pnpm exec tsx scripts/quant/cancel-latency-read.ts --env <env> --build-sha <sha> --since <iso>` confirming `cancelP95Ms <= 2000` with `cancel_censored_count = 0` and zero ghost-cancel loops.
  3. `pnpm exec tsx scripts/quant/maker-quant-health-read.ts --env <env>` (verifying `weightedPairCost`, `totalMatchedShares`, `residualPnlUsd` / `conservativeResidualLossUsd`, and 60s Data API `/v2/trades` print markout `DEFAULT_MARKOUT_HORIZON_MS = 60_000`) plus `scripts/quant/v0-vs-v1-compare.ts` (unlanded on `main` `0890d3614`; [PR #508](https://github.com/cogni-dao/poly/pull/508)) before promoting or scaling slots. Reserve book-mid markout claims for direct book-mid captures per `market-maker-pricing-engine` §Calibration.

## 3. Target Post-Hardening Config Presets

> **Strict schema compatibility warning (`origin/main` `0890d3614`):** `MarketMakerPlannerConfigSchema` (`packages/poly-node-contracts/src/poly.account-algorithms.v1.contract.ts`) and `MarketMakerConfigSchema` (`app/src/features/algorithms/market-maker/definition.ts`) on `0890d3614` are `.strict()` `market-maker-config-v3` (10 keys: `pairSum`, `levels`, `sizeShares`, `maxSpreadCents`, `inventoryCapShares`, `marketCapUsd`, `realizedLegCap`, optional `observationSlots`, `lookaheadMs`, `firstEntryWindowMs`). Both presets below are **target post-hardening configs** requiring the P000 planner/ranker/lane hardening tracks (`v1` adds `engineVersion`, `cancelP95Ms`, `filledLegPauseMs`, `requoteTicks` with `realizedLegCap` ignored; P000 hardening adds `minHalfSpreadCents`, `velocityPauseCents`, `minFairPrice`, `maxFairPrice`, `maxUnhedgedCostUsd`, `maxHedgePairSum`, and `market-ranker/v1` gates). **Do not** strip unlanded keys to run these on `0890d3614`: stripping them leaves `market-ranker/v0`, `floorShares` martingale expansion, and strict `>` active, and setting `realizedLegCap: true` on `v0` caps hedges at `pairSum: 0.96` rather than `maxHedgePairSum: 1.01`.

### A. 2-Slot Canary (`cbc751e0`, `$125` Bankroll)
```json
{
  "market": {
    "kind": "ranked_universe",
    "liveSlots": 2,
    "paperSlots": 8,
    "sports": ["soccer", "nba", "cbb", "nhl"]
  },
  "maxMarkets": 2,
  "config": {
    "engineVersion": "v1",
    "levels": 1,
    "pairSum": 0.96,
    "minHalfSpreadCents": 2,
    "maxSpreadCents": 4,
    "minFairPrice": 0.20,
    "maxFairPrice": 0.80,
    "sizeShares": 5,
    "inventoryCapShares": 10,
    "marketCapUsd": 40,
    "maxUnhedgedCostUsd": 15,
    "maxHedgePairSum": 1.01,
    "realizedLegCap": true,
    "cancelP95Ms": 250,
    "filledLegPauseMs": 30000,
    "velocityPauseCents": 3,
    "requoteTicks": 2,
    "observationSlots": 10,
    "lookaheadMs": 14400000,
    "firstEntryWindowMs": 30000
  },
  "risk": {
    "nightLossStopUsd": 15,
    "lossBudgetUsd": 45,
    "maxOpenCostUsd": 80
  }
}
```
- **Capital check:** `2 slots * $40 marketCapUsd = $80 = maxOpenCostUsd` (fits `$125` bankroll with `$45` free USDC.e reserve for hedge/mark headroom; `$15` max unhedged carry per market).

### B. 2-to-4 Slot Production (`2aa53f4c`, `$950` Bankroll)
Start on `2aa53f4c` with the **2-slot baseline** (`liveSlots: 2, maxMarkets: 2, maxOpenCostUsd: 160`), then graduate to `liveSlots: 4, maxMarkets: 4, maxOpenCostUsd: 320` only after all scaling gates below pass at the same `planner_digest` + `config_hash`:
```json
{
  "market": {
    "kind": "ranked_universe",
    "liveSlots": 2,
    "paperSlots": 12,
    "sports": ["soccer", "nba", "cbb", "nhl", "nfl", "mlb"]
  },
  "maxMarkets": 2,
  "config": {
    "engineVersion": "v1",
    "levels": 1,
    "pairSum": 0.96,
    "minHalfSpreadCents": 2,
    "maxSpreadCents": 4,
    "minFairPrice": 0.20,
    "maxFairPrice": 0.80,
    "sizeShares": 10,
    "inventoryCapShares": 20,
    "marketCapUsd": 80,
    "maxUnhedgedCostUsd": 25,
    "maxHedgePairSum": 1.01,
    "realizedLegCap": true,
    "cancelP95Ms": 250,
    "filledLegPauseMs": 30000,
    "velocityPauseCents": 3,
    "requoteTicks": 2,
    "observationSlots": 16,
    "lookaheadMs": 14400000,
    "firstEntryWindowMs": 30000
  },
  "risk": {
    "nightLossStopUsd": 60,
    "lossBudgetUsd": 180,
    "maxOpenCostUsd": 160
  }
}
```
- **2 → 4 Slot Scaling Gates (promote `liveSlots: 2 -> 3 -> 4`, `maxMarkets: 2 -> 3 -> 4`, `maxOpenCostUsd: 160 -> 240 -> 320`):**
  1. **`>= 30` resolved markets** (`>= 150` fills) on the 2-slot cohort (`quant-proof-checklist` first-look floor; full edge claim needs `>= 100` markets, `t >= 3`).
  2. **Non-negative markouts** (`mean >= 0c` on 60s trade-print markouts in `maker-quant-health-read.ts` and book-mid markouts where captured).
  3. **`cancelP95Ms <= 2_000ms`** sustained (`cancel_censored_count = 0`, zero ghost-order retries).
  4. **Positive net P&L** (matched pair profit strictly exceeds unmatched directional drift, with weighted pair VWAP `<= 0.98`).
  5. **Bankroll headroom:** `maxOpenCostUsd <= 35%` of total available USDC.e (`$320 / $950 = 33.7%` at 4 slots), and `liveSlots * marketCapUsd <= maxOpenCostUsd` (never jump straight to `8+` slots).
