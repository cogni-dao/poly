# copy-trade · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft

## Purpose

Thin copy-trade slice — the shared `AlgorithmDefinition` registry is the only runtime planner seam for all five families. It validates explicit facts/config, binds an immutable version identity, and returns a venue-blind economic decision. The fill pipeline and position-gap actor translate those decisions into shared trading intents; algorithms never persist, submit, cancel, log, or shape dashboard attempts. Placement primitives + order ledger live in `features/trading/`, observation lives in `features/wallet-watch/`, and cap + scope enforcement lives downstream inside `PolyTraderWalletPort.authorizeIntent`.

## Pointers

- [Phase 1 spec](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md)
- [Multi-tenant auth spec](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md)
- [Root poly node AGENTS.md](../AGENTS.md)
- Sibling layers: [../trading/AGENTS.md](../trading/AGENTS.md), [../wallet-watch/AGENTS.md](../wallet-watch/AGENTS.md)

## Boundaries

```json
{
  "layer": "features",
  "may_import": ["features", "ports", "core", "shared", "types"],
  "must_not_import": [
    "app",
    "adapters/server",
    "adapters/worker",
    "bootstrap",
    "contracts"
  ]
}
```

`copy-trade/` may import from sibling `features/trading/` and `features/wallet-watch/`. It is the ONLY slice that crosses both.

## Public Surface

- **Exports (pure):** `ALGORITHM_DEFINITIONS`, `evaluateAlgorithm()`, and `AlgorithmDefinition` — the stable runtime seam. Every evaluation returns canonical economic actions plus `algorithm_id`, `algorithm_version_id`, `config_hash`, `input_snapshot_id`, `assignment_id`, and `correlation_id`. `planMirrorFromFill()` and `planPositionGapBook()` remain pure family implementations behind this seam, not runtime entry points.
- **Exports (types):** `MirrorTargetConfig` (carries `billing_account_id` + `created_by_user_id` + `sizing` + `placement` + optional `position_followup` + optional `min_target_side_fraction` + optional `vwap_tolerance`), `RuntimeState` (optional `position: MirrorPositionView` + `target_position: TargetConditionPositionView`), `MirrorPositionView` (per-condition mirror cache view — authority #4 only, signal not truth; see `https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md`), `TargetConditionPositionView` (live target position read model; v0 Data API, vNext Postgres-backed), `MirrorPlan` (place variant carries optional `wrong_side_holding_detected: boolean`), `MirrorReason` (includes `target_dominant_other_side`, `vwap_floor_breach`), `PlanMirrorInput` (includes optional market `tick_size`), `SizingPolicy` (`min_bet` | `target_percentile` | `target_percentile_scaled`), `PlacementPolicy` (`mirror_limit` | `market_fok`).
- **Exports (pure):** `aggregatePositionRows(rows) → Map<condition_id, MirrorPositionView>` — collapses generic `PositionIntentAggregate[]` from trading into the mirror-vocabulary view. Called per-tick from mirror-pipeline.
 - **Exports (pipeline):** `runMirrorTick(deps)` — orchestrates wallet-watch → registry evaluation → runtime-owned `OrderIntent` → the ledger-stamped paper/live venue. BUY path inspects `findOpenForMarket` with the exact token; SELL cancels only that token. Unsupported multi-target cleanup alone uses `findOpenForMarketSafetyCancellation`. Historical get/cancel/reconcile always use each ledger row's durable `mode`. Position-gap runs through `startPositionGapActor()` and the same registry, never the legacy fill planner.
 - **Exports (target book, bug.5074):** `createTargetFillBook()` → `{applyFill, adoptSnapshot, viewAsOf, portfolioValue, stats}`, `bookFillFromFill(fill)`, `bookRowFromPosition(position)` (all pure, in `target-fill-book.ts`); `createBookFirstTargetReads({book, now_ms, readConditionFallback, readPortfolioFallback})` and `applyBookOnFetch(source, book, now_ms)` (composition in `target-book-reads.ts`); types `TargetPositionRead`, `TargetPortfolioValueRead` (in `types.ts`).
 - **Exports (target source):** `CopyTradeTargetSource` port + `EnumeratedTarget` shape, `envTargetSource(wallets)` (local-dev), `dbTargetSource({appDb, serviceDb})` (production). Two methods: `listForActor(actorId)` (RLS-clamped) + `listAllActive()` (the ONE sanctioned BYPASSRLS read; activation is a grant-aware EXISTS predicate over `poly_wallet_connections` + `poly_wallet_grants` — kind-agnostic, so paper and live accounts activate on one rule, and ONE row per target no matter how many connections/grants the account holds).

## Invariants

- **COPY_TRADE_ONLY_COORDINATES** — files in this slice MAY import `features/trading/` and `features/wallet-watch/`. They MUST NOT import each other's internals except through the public barrel.
- **NO_KILL_SWITCH** (bug.0438) — copy-trade has no per-tenant kill-switch table. The cross-tenant enumerator's `target × connection × grant` join is the sole gate. Stopping mirror placement for a tenant is done via DELETE on the target row (or revoking the grant/connection).
- **INTENT_BASED_CAPS** — caps count against intent submissions, not partial fills. **Enforced downstream** inside `PolyTraderWalletPort.authorizeIntent`, not here.
- **CAP_IS_PER_TOKEN_ID** (bug.5004; supersedes `CAP_IS_PER_CONDITION_ID` from bug.5054) — per-target `max_usdc_per_condition` is the cumulative-intent budget per `(conditionId, token_id)`. YES and NO outcome tokens of the same conditionId each get an independent per-leg budget, so a hedged binary can accumulate up to `2 × max_usdc_per_condition` of gross intent against one conditionId — operator-level dollar bound lives at `authorizeIntent` (`CAPS_LIVE_IN_GRANT`). Different conditionIds each get independent per-leg budgets. DB column `mirror_max_usdc_per_trade` and Loki decision-log field `mirror_max_usdc_per_trade` retained for external compatibility. See spec invariant of the same name.
- **IDEMPOTENT_BY_CLIENT_ID** — repeat decisions with the same `(target_id, fill_id)` are silently dropped via `already_placed_ids`.
- **PLANNER_IS_PURE** — `planMirrorFromFill` has no I/O, no env reads, no clock reads, no grant reads. All runtime state handed in explicitly.
- **REGISTRY_IS_THE_ONLY_PLANNER_SEAM** — runtime code selects one registered `AlgorithmDefinition` (five copy families plus the target-free `poly.late-settle`, task.1791071059, and `poly.market-maker.two-sided`, task.1791071054) and calls `evaluateAlgorithm()`. It must not call a family planner directly.
- **MARKET_MAKER_PLANNER_IS_SELF_CONTAINED** (task.1791071054) — `market-maker/` imports nothing outside itself and does no I/O; its git tree hash is the committed `MARKET_MAKER_PLANNER_DIGEST` that every decision row carries (`market-maker-plan.test.ts` fails on drift). `market-maker-runtime.ts` assembles the snapshot (facts feed + `TenantOrderLedger.marketExposure`) and hands `features/trading/quote-session.ts` a venue-blind decision. `market-maker-lane/` owns the facts feed (books, rules, game state in planner types), live-NBA selection and the lane (a slate of up to `maxMarkets` sessions, default 1, ceiling 20 live and 50 paper, one per market, one or more lanes per environment; a live market that finds every slot taken is refused `slate_full`; a finished market frees its slot after its cancels; task.1791071066) and the broad canary (task.1791071078): the `live_soccer_then_nba` selector (live soccer team-win moneylines and each game's busiest spread, tick 0.01, by volume, then each live NBA game's moneyline and busiest total, games by volume; `live_nba_moneyline_and_total` is the NBA half alone) and the `ranked_universe` selector (task.1791071081: `buildMarketMakerUniverse` lists every live two-outcome sports market, binary or neg-risk, any league, tick 0.01, with one exclusion reason per dropped market; the pure ranker `market-maker/rank-markets.ts`, inside the planner digest, ranks it by a frozen league prior, volume, spread, liquidity and minutes left; top X live under a hysteresis of X+5 for 3 re-ranks, next Y paper; one `poly.market_maker.rank` line per re-rank) and `risk.ts`, the nightly loss stop, total loss budget and open-cost cap read from `TenantOrderLedger.algorithmExposureSince` and marked at Gamma prices; a reached limit stops every session and logs one `risk_stop` line; bootstrap only constructs its ports and starts/stops it.
- **VERSION_BINDS_BEHAVIOR** — `algorithm_version_id` hashes algorithm ID, exact runtime-supplied Git SHA, planner code version, input-contract version, config-schema version, and exact validated config hash. Missing/malformed revision prevents the mirror runtime from starting. The input snapshot is hashed separately.
- **RUN_FACTS_OFF_THE_INPUT_ID** (task.1791071031) — a definition with `splitInput`/`joinInput` hashes only decision facts into `input_snapshot_id`; the clock, venue quotes and refresh stamps are `runFacts` stored on `poly_position_gap_runs.run_facts`. The planner always receives `joinInput(facts, runFacts)`, and replay joins the stored rows the same way. Design: `https://poly.cognidao.org/knowledge/position-gap-run-facts`.
- **ALGORITHM_OUTPUT_IS_VENUE_BLIND** — decisions may name side, size, shares, and limit price. They must not name provider, placement/order type, client order ID, market presentation fields, signing, persistence, logs, or terminal execution state.
- **ATTEMPTS_ARE_RUNTIME_OWNED** — every family persists the same first-class lineage columns on decision and ledger rows. `/api/v1/poly/copy-trade/attempts` projects a single decision-backed API shape; algorithm reason and execution terminal reason remain separate.
- **TARGET_POSITION_IS_CONTEXT** — target-wallet position data is read outside the planner and supplied as `RuntimeState.target_position`; it is context for branch selection (target-dominance + VWAP) and follow-up policy, not a persisted authority in this slice.
- **TARGET_BOOK_IS_CHAIN_FED** (bug.5074) — `target-fill-book.ts` (pure reducer, explicit `now_ms`, no I/O) holds one target's per-token position as the latest Data API snapshot row plus the chain fills after it. One book per chain source, owned by the bootstrap `startPollForTarget` closure (no registry); fed only by fills already drained from wallet-watch and rows from the source's existing 60s positions walk. `target-book-reads.ts` answers the mirror's per-fill condition position and whole-book value from the book and runs the existing Data API read when the book is unavailable (no snapshot, snapshot older than 180s, wall-clock fill, retention cap, held size with no price). The view is as-of the deciding fill's chain key; cost is ex-fee `entry_cost_usdc`; unknown is unavailable, never 0. Decision logs carry `target_position_source`, `target_book_age_ms`, `target_book_rows_after_fill`, `target_book_unavailable_reason` (why a fallback ran, also when the fallback read fails), `target_token_size`, `target_value_observed_at`; `poly.mirror.target_book.reconcile` logs each adopted snapshot.
- **BOOK_MISSES_UNRESOLVED_FILLS** (bug.5074) — a chain fill the source drops (`metadata_unresolved`, `schema_invalid`, a `removed:true` reorg retraction) never reaches the book, and a reorged fill already applied is never recalled. The next positions-walk row replaces the token and the book never refetches to heal. The fidelity comparison (`comparisons`, `mismatches`, `dominant_flips` on the reconcile line, with a `skipped_*` count per reason) measures the residue only for tokens the book has seen; a token whose every fill was dropped and that had no prior row is not compared (`skipped_cold`).
- **TARGET_DOMINANCE_DRIVES_BRANCH** (bug.5048) — when `config.min_target_side_fraction` is set + target data available, target's per-condition side fractions select the branch first; our position state routes within. Minority-side fills (below threshold) always skip as `target_dominant_other_side`, regardless of position state. Hedges only fire on above-threshold opposite-side fills. See spec branch table in `poly-copy-trade-execution.md`.
- **NEVER_PAY_ABOVE_TARGET_VWAP** (bug.5048, bug.5008) — when `config.vwap_tolerance` is set, `fill.price > target_vwap_for_fill_token + tolerance` → skip `vwap_floor_breach`. Asymmetric upward gate. A configured tolerance with missing/invalid benchmark evidence skips for every policy; position-gap BUY also skips with no tolerance; fill-family SELL closes remain registry-planned but do not apply a BUY entry-price gate.
- **BUY_GATES_FAIL_CLOSED_WITHOUT_TARGET_POSITION** (bug.5053) — a BUY whose config relies on target-position facts (`planRequiresTargetPosition`: dominance threshold, VWAP tolerance, follow-up, or target-based sizing) and has no `state.target_position` skips `target_position_unavailable`; the dominance/VWAP gates are never silently off. SELL/close paths are unchanged.
- **ENTRY_PRICE_FLOOR_OPT_IN** (story.5028) — `target_percentile_scaled` sizing may carry `min_entry_price` (0–1); a BUY whose tick-normalized target fill price is below it skips `below_entry_price_floor` (before the target-position gates; SELLs never gated). Undefined ⇒ off and the key is omitted so `config_hash` is unchanged. Persisted per target as `poly_copy_trade_targets.min_entry_price` (numeric(5,4), NULL = off; API `min_entry_price` on target create/PATCH + copy-setup read; Target-percentile editor input); enumerator -> reconciler fingerprint -> `buildMirrorTargetConfig({ minEntryPrice })`.
- **NO_SYNTHETIC_SELL_IN_LEGACY_POLICIES** — legacy sizing policies never invent a SELL to rebalance; wrong-side residue holds to redemption and target SELL fills may only close held shares. `position_gap` v2 is the explicit exception: a target SELL trigger may close only the mirror shares above its newly scaled desired quantity, never open a short.
- **OPTION_C_TOLERATES_MULTI_TARGET** (bug.5048) — when wallet holds the non-dominant side from another target's activity AND current target's dominant-side fill arrives, planner opens a parallel dominant-side leg + sets `wrong_side_holding_detected: true`; pipeline increments `poly_mirror_wrong_side_holding_total` + emits WARN log.
- **PRICE_TICK_NORMALIZED** — when market constraints include `tick_size`, `planMirrorFromFill` rounds target fill prices to the nearest valid CLOB tick before sizing / ledger insert, or skips with `price_outside_clob_bounds` when the price is not representable.
- **MIRROR_REASON_BOUNDED** — `MirrorReason` is an enum; used verbatim as a Prom label. Includes `already_resting` (task.5001).
- **PLACEMENT_DISCRIMINATOR_IN_ATTRIBUTES** — `intent.attributes.placement ∈ {"limit","market_fok"}` is the only source of truth for adapter order-type. Shared `OrderIntent` port stays clean.
- **DEDUPE_AT_DB** — `findOpenForMarket` returns the resting row(s); the staleness check (`isRestingPriceStale`) decides skip-as-already_resting vs cancel-then-place. The `poly_copy_trade_fills_one_open_per_market_token` partial unique index is the correctness backstop; `AlreadyRestingError` from `insertPending` still converts to `skip/already_resting`. (bug.5035 widened the gate from boolean to price-aware.)
- **MIRROR_BUY_CANCELED_ON_TARGET_SELL** — every SELL fill cancels any open mirror order on `(target, market)` BEFORE position-close. Cancel routes through `executor.cancelOrder` (404-idempotent).
- **TARGET_SOURCE_TENANT_SCOPED** — `listForActor` returns only the actor's own targets under appDb RLS. `listAllActive` is the only cross-tenant path; it runs under serviceDb and returns `(billing_account_id, created_by_user_id, target_wallet)` triples, filtered to tenants with an active `poly_wallet_connections` + at least one active `poly_wallet_grants` row so ungranted tenants never enter the pipeline.
- **TENANT_INHERITED_FROM_TARGET** — every fills/decisions write inherits `(billing_account_id, created_by_user_id)` from `TargetConfig`. The pipeline never reads tenant from anywhere else.

## Responsibilities

- Own the pure `planMirrorFromFill()` function and its input/output types.
- Own the `mirror-pipeline` that wires observation → planner → per-tenant executor dispatch.
- Stay thin — placement mechanics (executor, order-ledger) live in `features/trading/`; observation (Data-API, activity-poll) lives in `features/wallet-watch/`; per-tenant signing + cap enforcement lives in `adapters/server/wallet/` behind `PolyTraderWalletPort`.

## Notes

- **Not in this slice:** CLOB executor (in `features/trading/clob-executor.ts`); order-ledger I/O (in `features/trading/order-ledger.ts`); scheduler tick + bootstrap wiring (in `bootstrap/jobs/copy-trade-mirror.job.ts`); per-tenant executor factory (`bootstrap/capabilities/poly-trade-executor.ts`); Privy signing + `authorizeIntent` (`adapters/server/wallet/privy-poly-trader-wallet.adapter.ts`).
- **Removed (Stage 4, 2026-04-22):** `bootstrap/capabilities/poly-trade.ts` and its `PolyTradeBundle` — the single-operator prototype. `PolyTradeExecutorFactory` is the only placement path.
