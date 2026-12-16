# Market Maker Version 2 Specification: Multi-Level Ladder & Smart Universe Selection

- **Status:** Pre-registered specification (gated on `v1` candidate proof, `market-making-roadmap` P3 -> P4)
- **Family:** `poly.market-maker.two-sided` (`goal-dao-profit`, `story.5036`, `story.5037`, `story.5043`)
- **Primary KPI:** `maker-net-pnl-7d` (`calculatorId: "poly.algorithm-net-pnl@1"`, `goal-dao-profit` binding `>= 0 usdc`)

---

## 1. Entry Prerequisites (Hard Promotion Gates from `v1` -> `v2`)

No autonomous or production `v2` rollout occurs until a frozen-digest `v1` cohort passes ALL of the following measured via `scripts/quant/v0-vs-v1-compare.ts`:

1. **Sample depth:** `v1` cohort covers `>= 10` settled markets (`>= 150` live fills) across the frozen `v1` `planner_digest`, reconciled cleanly against Polymarket `/v2/activity` and `poly.account.maker-ledger-snapshot.v1` (NEVER `/v2/trades` for fills).
2. **Cancel-speed floor:** `cancelP95Ms <= 2_000 ms` over `>= 20` stale-quote cancels at the serving `buildSha` (`selectCancelLatencySamples`, `includePaths: ["replace", "blocked", "eager"]`, `censored` counted cleanly).
3. **Dual-horizon markout floor:** Both `30 s` and `60 s` markouts over the `v1` cohort satisfy `mean_30s >= 0` and `mean_60s >= 0`, with explicit source provenance (`book_mid` preferred when recorded; `trade_tape_proxy` labeled explicitly and never substituted silently) and zero hidden zero-fills on `missing`.
4. **KPI binding active:** `poly.algorithm-net-pnl@1` (`maker-net-pnl-7d`) is deployed and bound on `goal-dao-profit` via `scripts/quant/bind-algo-net-pnl-kpi.ts` so `/api/v1/metrics/goals` computes net realized P&L after fees automatically.

---

## 2. Version 2 Multi-Level Ladder (`h`, `h + 1c`, `h + 2c`)

### 2.1 Configuration (`MarketMakerConfig`)
Reuse existing `MarketMakerConfig.levels` (`plan.ts:236`, currently fixed at `1` in `v0`/`v1`) without fallback behavior:
- `levels: 1 | 2 | 3` (`z.union([z.literal(1), z.literal(2), z.literal(3)])` when `v2` lands)
- `levelStepTicks: number` (default `1` cent / `1` `0.01`-tick, configurable `1..3` ticks on `0.01`-tick books; integer >= `1`)
- `levelSizeShares?: readonly number[]` (optional per-level sizing; defaults to uniform `[sizeShares, ...]` across active levels)

### 2.2 Per-Level Pricing & Constraints
For each side $s \in \{A, B\}$ and level index $k \in \{0, \dots, \text{levels} - 1\}$:
1. Compute the Version 1 level-0 target bid $b_{s,0}$ using smoothed fair price, cancel-latency offset $h$ (`cancelP95Ms`), realized-leg cap (`realizedLegCap = true`), filled-leg pause (`30_000 ms`), and inventory skew.
2. Compute raw deeper bid $b_{s,k} = b_{s,0} - k \cdot \text{stepTicks} \cdot \text{tickSize}$, rounded down cleanly on the integer tick grid ($b_{s,k} \ge \text{tickSize}$).
3. **Hard invariants enforced independently at EVERY level $k$:**
   - **Post-only & no-cross:** $b_{s,k} < \text{bestAsk}_s$.
   - **Pair-sum conservation:** paired at every level $k$, $b_{A,k} + b_{B,k} \le \text{pairSum}$, AND against any unmatched opposite held VWAP, $b_{s,k} \le \text{pairSum} - \text{unmatchedVwap}_{\bar{s}}$.
   - **Venue notional floor (`MARKET_MAKER_VENUE_MIN_ORDER_USDC = 1`):** each emitted level's shares satisfy $\text{shares}_k \ge \lceil 1 / b_{s,k} \rceil$.
   - **Cumulative market & inventory caps:** Cumulative planned notional across levels $0 \dots k$ plus held cost cannot exceed `marketCapUsd`; cumulative open shares on side $s$ plus net unmatched inventory cannot exceed effective `inventoryCapShares` (`inventoryCapShares` applies to total resting + inventory exposure so multiple levels cannot pyramid unbounded one-sided exposure). If incremental level $k$ breaches `marketCapUsd` or `inventoryCapShares`, omit levels $\ge k$ deterministically (do not shrink below venue minimum into dust).
4. **Zero cancel churn on matching levels:** `MarketMakerOwnOrder` carries `level` (`plan.ts:281`). Diff desired quotes against owned orders by `(tokenId, level)`: keep exact price+size matches untouched, emit `cancels` (`reason: "replaced"`) only for drifted `(tokenId, level)` orders or retired levels $k \ge \text{levels}$.

### 2.3 Version 2 Calibration & Promotion Check
- Level-specific markouts MUST be logged/segmented by `level`: `markout_30s(level k >= 1)` must be **non-inferior** to `markout_30s(level 0)` (not worse than level 0 within SE / above `-0.5c`), confirming deeper queue priority captures spread without toxic sweep selection.

---

## 3. Smart Universe Selection (`market-ranker/v1`)

### 3.1 Motivation & Scope
In `v0`/`v1`, `MARKET_RANKER_CONFIG` (`rank-markets.ts`) uses frozen RN1 90-day matched-pair priors (`soccer:moneyline +6.43`, `soccer:spreads +5.20`, `nba:totals +1.63`, `nba:spreads +0.38`, `nba:moneyline -0.64`) as a relative ordering heuristic (`PRIOR_IS_FROZEN`). Prior updates must NEVER happen from candidate/live peeking inside 15m or 2h cadence loops.

### 3.2 Pre-Registered Calibration Protocol
1. **Out-of-sample holdout requirement (`quant-proof-checklist`):**
   - Collect `>= 100` settled maker markets (`bug.5155` active-session protection active, contaminated copy/late-settle conditions excluded via writer guard).
   - Split cleanly by settlement timestamp / pre-registered out-of-sample cohort (development slice -> frozen holdout slice); never retune priors inside the holdout window.
   - Measure **cost-complete realized net P&L per market** (after fees, including unmatched residual leg outcomes, computed by `poly.algorithm-net-pnl@1` / `maker-ledger-snapshot`), paired with **event-clustered standard errors** (multiple lines within one `eventSlug` share correlated outcome shocks).
2. **Candidate Upgrade (`market-ranker/v1`):**
   - Adjust sport/market-type priors $P(\text{sport}:\text{marketType})$ and liquidity/spread penalties ONLY for cells with pre-registered net edge passing **$t \ge 3.0$** net of fees (`quant-proof-checklist`), demoting negative-net categories below neutral/unmeasured floor rather than promoting noisy winners.
   - Keep `rankMarkets()` pure, deterministic (ties broken by `conditionId`), and strictly bounded inside `planner/` so `MARKET_MAKER_PLANNER_DIGEST` tracks every weight change cleanly as a new read cohort.
   - Keep `lane.ts` active-session capacity hysteresis (`bug.5155`) scoped strictly to held live-eligible sessions (`sessions.has(conditionId)`).

---

## 4. Exact Implementation Rollout Order (Post-`v1` Proof)
1. Deploy & verify `bind-algo-net-pnl-kpi.ts --apply` (`maker-net-pnl-7d` active on `goal-dao-profit`).
2. Freeze `v1` `planner_digest` cohort; collect `>= 10` games / `>= 150` fills on `candidate-a` + prod `v0` comparison via `v0-vs-v1-compare.ts`.
3. Once `v2PromotionGate.ready === true`, open dedicated `v2` planner PR (`planner/plan.ts`, `definition.ts`) + unit falsifiers for levels `1..3` pairSum/minOrder/cap/non-churn invariants.
4. Once `>= 100`-market settled net P&L reaches $t \ge 3$ on event-clustered holdout, ship `market-ranker/v1` in its own PR.
