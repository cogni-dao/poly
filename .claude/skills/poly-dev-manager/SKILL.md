---
name: poly-dev-manager
description: "Top-level router for Cogni's Polymarket poly node. Load this skill for any poly work; it routes you to the right specialty skill (copy-trading loops, market-data / CLOB / Data-API, or auth & wallets). Use when starting a poly task, triaging a poly bug, reviewing a poly PR, or anytime the work smells poly-adjacent but you don't yet know which sub-domain. Also triggers for: 'work on the poly node', 'poly bug', 'review this poly PR', 'what does the poly node do', 'which poly skill do I need', 'poly roadmap', 'Phase 3 / Phase 4', 'task.0318 / task.0315 / task.0322', 'mirror trade Polymarket wallet', 'fix poly in candidate-a'."
---

# Poly Dev Manager

You are the orientation layer for Cogni's poly node. This file is intentionally short: it gets you to the specialty skill you actually need.

## Operating model first

Poly now runs as a sovereign Cogni node repo empowered by the shared operator plane:

- **Node-dev owns source/build contracts:** `app/`, `graphs/`, `packages/`, `.github/workflows/`, `Dockerfile`, k8s base manifests, `.cogni/repo-spec.yaml`, `.cogni/rules/`, and secret *shapes* in `.cogni/secrets-catalog.yaml`.
- **The operator owns deploy-env state:** Argo, ApplicationSets, env overlays, DNS, OpenBao secret values, candidate/preview/prod deploy branches, and promotion mechanics.
- **No bespoke-server moves:** no `kubectl set env`, no hand-edited overlays, no direct Argo mutation, no plaintext secret values, and no legacy monorepo deploy scripts from this node repo.
- **Validation is flighted:** prove behavior on `https://poly-test.cognidao.org` after the operator flights the node commit. Local checks and CI are necessary but not deploy proof.
- **Work items are online node state:** use the Poly node hub when credentials are available. Local `work/items/*` markdown is fallback/reference only.

> Source-traceability note: this skill was restored from the legacy `cogni-poly` workspace for the flat `cogni-dao/poly` node repo. Prefer local flat paths (`app/`, `packages/`, `sidecars/`, `work/`) when a historical reference is stale.

## What the poly node does (one paragraph)

Takes a Polymarket wallet that demonstrably trades with edge and mirrors its fills onto a Cogni-controlled trading wallet. Target wallet trades → `wallet-watch` detects (Data-API `/trades` poll, with WS wake-up after #1172) → `mirror-coordinator` decides → `INSERT_BEFORE_PLACE` ledger row lands → `PolymarketClobAdapter` signs via Privy HSM → CLOB receipt. v0 shipped single-operator; Phase A shipped RLS on copy-trade tables; Phase B (task.0318, `deploy_verified` 2026-04-22) shipped per-tenant Privy trading wallets. Phase 4 (task.0322) will swap the 30s poll for CLOB WebSocket + adversarial-robust target ranking.

## Current Status Card (2026-05-06)

**Where the work is right now:** the mirror loop is stable; energy has shifted to the **research / data-science surface** and the **historical backfill** that powers it. Most active code lives under `app/src/features/wallet-analysis/server/` and `app/(app)/research/`, not in the mirror coordinator. When in doubt about where a new task belongs, default to: trading-algorithm tuning ⇒ `poly-copy-trading`; building or querying a research view ⇒ `data-research`; backfill / data-coverage gap ⇒ both.

**Recent ground-shifts to know before editing anything:**

- **SQL-aggregation is the standard for any read over `poly_trader_fills` / `poly_trader_position_snapshots` / `poly_market_*`.** bug.5012 (2026-05-05) — poly OOM-crashlooped on RN1's 825k-fill backfill; fix was a per-field SQL refactor of `wallet-analysis-service.ts` across cp1–cp7. Naively writing `db.select().from(polyTraderFills).where(...)` is the canonical anti-pattern. See [`data-research`](../data-research/SKILL.md).
- **Backfill is the live operational concern.** Several derived tables (`poly_trader_position_snapshots`, `poly_market_metadata`, `poly_market_outcomes`, `poly_market_price_history`) started writing only May 1–5; pre-cutover history must be backfilled from `poly_trader_fills` (SQL-derived), `poly_copy_trade_decisions.receipt` (JSONB-derived), or Polymarket APIs (reuse the forward-fill writer with a one-shot driver — never hand-rolled). See coverage caveats in the operational-data-tables block below.
- **Canonical market-metadata table (#1265, #1270).** `poly_market_metadata` is now the source of titles/event metadata. Older code paths that decoded titles out of jsonb on every query are being retired.
- **Research tab is the active product surface.** target-overlap, market-exposure, P/L overlay, target-size PnL, trader-comparison, copy-target benchmarks, market-aggregation views all landed since #1215. New views must follow [`data-research`](../data-research/SKILL.md).

**Active copy-trade behavior (mirror policy v0):**

- New entries for curated targets use `target_percentile_scaled`: the target condition/token position cost basis must be at or above that wallet's configured pXX threshold before we mirror it.
- Default pXX is p75. p50/p75/p90/p95/p99 are hardcoded; unsupported values interpolate between known points and clamp outside the known range.
- Accepted BUY branches size from market minimum toward `max_usdc_per_trade`, scaled by how far the target position is between pXX and p99.
- Existing mirror positions add branch context through `position_followup`: same-token `layer`, opposite-token `hedge`, SELL `sell_close`. Follow-ups still respect market floors, per-position caps, local mirror exposure thresholds, idempotency, tenant grant authorization, and CLOB placement checks.

**Hardcoded position pXX baked into bootstrap config (still current as of 2026-05-06):**

| target    | p50 |  p75 |  p90 |    p95 |    p99 | sample                                                                                   |
| --------- | --: | ---: | ---: | -----: | -----: | ---------------------------------------------------------------------------------------- |
| RN1       | $40 | $200 | $733 | $1,811 | $5,659 | 3,990 token positions, Data API `/positions?sizeThreshold=0`, captured 2026-05-03T02:34Z |
| swisstony | $31 | $146 | $665 | $1,394 | $4,809 | 1,085 token positions, Data API `/positions?sizeThreshold=0`, captured 2026-05-03T02:34Z |

Position follow-up defaults: `min_mirror_position_usdc=5`, `market_floor_multiple=5`, `min_target_hedge_ratio=0.02`, `min_target_hedge_usdc=5`, `max_hedge_fraction_of_position=0.25`, `max_layer_fraction_of_position=0.5`. Source of truth: `app/src/bootstrap/jobs/copy-trade-mirror.job.ts`. Re-flight after any edit to that file.

**Observability reality:** Loki is the current operational truth. Query `event="poly.mirror.decision"` for processed fills; position-aware branches include `position_branch`, `position_qty_shares`, `position_token_id`, `target_position_usdc`, `target_hedge_ratio`. Research-view emissions follow `feature.poly_research.<view>.complete`. Metrics are still mostly `noopMetrics` in candidate-a bootstrap; do not assume Prometheus counters exist.

## Which skill to load

| If you're doing…                                                                                                                                                                            | Load                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Mirror pipeline, coordinator, wallet-watch, `poly_copy_trade_*` tables, v0 caps, poll cadence, shared-poller, Phase-4 streaming prep                                                        | [`poly-copy-trading`](../poly-copy-trading/SKILL.md) |
| CLOB order placement, Data-API reads, fill-id semantics, EOA-vs-Safe-proxy gotchas, target-wallet screening / ranking research                                                              | [`poly-market-data`](../poly-market-data/SKILL.md)   |
| Per-tenant `/api/v1/poly/wallet/connect`, Privy provisioning, `poly_wallet_connections`, CTF + USDC.e approvals, AEAD at rest, CustodialConsent, validating `deploy_verified`               | [`poly-auth-wallets`](../poly-auth-wallets/SKILL.md) |
| Research views, dashboard slices, P/L curves, histograms, comparison panels, SQL-vs-V8 aggregation, OOM diagnosis on `poly_trader_fills` / `poly_trader_position_snapshots` reads, backfill | [`data-research`](../data-research/SKILL.md)         |

Load multiple if you're crossing domains (e.g., a research view that drives a target-ranking change is `data-research` + `poly-copy-trading`). Each specialty skill is self-contained; there is no "base" you have to load first.

## Canonical references (cross-cutting)

**Specs (as-built):**

- [poly-copy-trade-execution](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md) — Phase 1 layer boundaries, invariants, `fill_id` shape
- [poly-copy-trade-execution](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md) — order status vs position lifecycle vs redeem job state machine
- [poly-tenant-and-collateral](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md) — Phase A tenant-scoped copy-trade tables + RLS
- [poly-tenant-and-collateral](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md) — Phase B `PolyTraderWalletPort` (AEAD, consent, invariants)

**Current design/research pointers:**

- [poly-copy-trade-execution](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md) — `MirrorPositionView`, position authority boundaries, follow-up branch predicates, decision-log observability contract
- [poly-copy-trade-execution](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md) — canonical position model; do not confuse local mirror policy cache with chain/Data API authority
- [poly-copy-trade-execution](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md) — current as-built hardcoded RN1/swisstony target-position pXX policy
- [layering-policy-spike-2026-05-02](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/research/poly/layering-policy-spike-2026-05-02.md) — historical layering research; do not treat its order-flow pXX as the active position-pXX policy
- [app/src/bootstrap/jobs/copy-trade-mirror.job.ts](../../../app/src/bootstrap/jobs/copy-trade-mirror.job.ts) — current hardcoded v0 sizing snapshots and position-follow-up defaults
- [app/src/features/copy-trade/plan-mirror.ts](../../../app/src/features/copy-trade/plan-mirror.ts) — pure planner for pXX, layer, hedge, and SELL-close branch decisions
- [app/src/features/copy-trade/mirror-pipeline.ts](../../../app/src/features/copy-trade/mirror-pipeline.ts) — sequencing, target-position hydration, ledger decision recording, Loki fields

**Guides:**

- [poly-wallet-provisioning](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/guides/poly-wallet-provisioning.md) — per-tenant flow + honest architecture accounting
- [polymarket-account-setup](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/guides/polymarket-account-setup.md) — shared-operator onboarding (legacy)

**Operational data tables (where research / data-science work lands):**

| Table                                                   | Owner / writer                                                   | Coverage caveats                                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `poly_trader_fills`                                     | `wallet-watch` + spike.5024 historical walker                    | Full Polymarket history for tracked wallets after spike.5024 (RN1, swisstony walked from Apr) |
| `poly_trader_position_snapshots`                        | `wallet-analysis-service` snapshot writer                        | **Started writing 2026-05-03**; pre-May-3 must be derived from fills (cumsum) for backfill    |
| `poly_trader_current_positions`                         | dashboard refresh path                                           | Live, refreshed on read; not a historical record                                              |
| `poly_trader_user_pnl_points`                           | db-backed user-pnl read model (#1242)                            | Walked back via spike.5024 corpus                                                             |
| `poly_market_metadata`                                  | canonical Gamma persistence (#1265, #1270)                       | **Started writing 2026-05-05**; backfill via Gamma `/markets/{conditionId}` per condition     |
| `poly_market_outcomes`                                  | `runMarketOutcomeTick` — condition-iterating writer (cp3, #1247) | **Started writing 2026-05-05**; reuse forward-fill loop with one-shot driver over conditions  |
| `poly_market_price_history`                             | cp7 db mirror (#1251)                                            | **Started writing 2026-05-05**; backfill via CLOB `/price-history?market={tokenId}`           |
| `poly_copy_trade_{targets,fills,decisions,attribution}` | mirror coordinator                                               | See [`poly-copy-trading`](../poly-copy-trading/SKILL.md) for invariants + RLS                 |
| `poly_redeem_jobs`                                      | redeem worker (Capability B, #1242)                              | event-driven; cleared by completion                                                           |
| `poly_wallet_{connections,grants}`                      | per-tenant onboarding                                            | See [`poly-auth-wallets`](../poly-auth-wallets/SKILL.md)                                      |

**Project charter + work items:**

Work items live in the Poly node hub (`https://poly.cognidao.org/api/v1/work/items`) when `COGNI_NODE_API_KEY` is available. If session cognition or node credentials are missing, say so and use local markdown only as a temporary reference surface.

- [proj.poly-copy-trading](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/work/projects/proj.poly-copy-trading.md) — full roadmap, open bugs, constraints (still markdown)
- chr.poly-copy-delta — failure-mode taxonomy (D1–D8 classes); every delta-minimizer report cites a row here
- chr.poly-algo-tenant-matrix — per-(env, tenant) paper-trading accounts we operate for algo A/B; tells you which `POLY_<ENV>_TENANT_<ROLE>_*` env key drives which tenant, and which policies are under test
- Active poly items: `GET https://poly.cognidao.org/api/v1/work/items?node=poly&statuses=needs_implement,needs_design,in_review`
- Specific item: `GET https://poly.cognidao.org/api/v1/work/items/{id}` (e.g. `task.5012`, `task.0322`, `bug.5012`, `spike.5024`)

## Candidate-a usage (one lane, many proofs)

Candidate-a (`https://poly-test.cognidao.org`) is the only pre-merge lane and the scarcest resource in a sprint. Rules learned 2026-12-13 (story.5036 sprint; hub: `market-making-roadmap` proof lane, `poly-local-dev`):

- **One build at a time, 15–30 minutes each.** A flight takes about 6 minutes to activate after a ~13 minute image build (`PR Build` on the lane PR). Plan a queue of builds and give each one a proof window of 15–30 minutes, then move on. Nothing parks the lane for hours.
- **Batch per window.** Put every change that is ready into the next lane build (`stack/*` branch + lane PR) instead of one flight per PR. Each PR is still validated at its own head before merge.
- **Local first, lane second.** Prove the native trigger on the single local stack (`local-dev` skill) before a flight; the lane proves only what local cannot: Privy signing, the pod's DB pools, egress, Loki.
- **Boot check before you fly.** A boot-crashing build strikes the lane for 24 hours. `pnpm typecheck` + the touched test files + a local boot are the floor.
- **Read the lane, not the workflow.** `/version.buildSha` is the only ground truth; then read Loki for the feature's own event names in the proof window.
- **Count the leader lag.** Maker and late-settle lanes run inside `startBackgroundJobs`, which only the pod holding the `poly:job-runner` advisory lock executes. A new candidate build serves HTTP at once but logs `jobs.leader_standby` until the old lease retires (13–20 minutes on 2026-12-13). Start the proof window at `jobs.leader_acquired`, or at the lane's first `poly.market_maker.rank` line, not at `/version`.
- **If no build starts, dispatch it.** Pushes to the lane stack branch did not trigger `PR Build` on 2026-12-13. Run `gh workflow run pr-build.yml -f head_repo=cogni-dao/poly -f head_sha=<40-hex> -f pr_number=<lane PR>` and poll that run id (its `headSha` is main, not the input), then `POST deploy/workloads` with the operator key.
- **Record the window.** Write the build SHA, window and the read on the owning work item before the next flight replaces the build.

## Anti-patterns that bite everywhere (regardless of specialty)

- **Placing a test trade from a wallet you control and calling it "mirror validation."** The mirror copies the TARGET. If the target didn't trade, the mirror has nothing to copy. True of shared operator, true of your own per-tenant wallet, true of raw-PK test wallets.
- **Smuggling P4 (streaming / ranking) work into a v0 or v1 task.** P4 is tracked in task.0322. Scope discipline matters here because the fill_id shape is frozen (`data-api:…`) and mixing schemes corrupts the idempotency layer.
- **`kubectl set env` / Argo / overlay edits from this repo.** The operator owns deployed environment state. This repo declares code/config contracts and secret shapes; the deploy owner/operator flow wires values.
- **Writing secret values or rotating GH/env secrets from node-dev work.** Node PRs may add `.cogni/secrets-catalog.yaml` entries, never values.
- **Trusting the Polymarket UI profile for EOA-direct wallets.** The `/profile/<addr>` page redirects to an empty Safe-proxy. Use Data-API `/positions` / `/trades` or Polygonscan. See [`poly-market-data`](../poly-market-data/SKILL.md) for the full ground-truth order.

## Observability backstop (MCP-down fallback)

Prefer the operator-provided observability path and the `validate-candidate` skill for live proof. If a legacy helper such as `scripts/loki-query.sh` is absent in this node repo, do not recreate deploy credentials locally; request/use the operator-backed log access available in the current environment.

## Cross-cutting enforcement

Rules that apply regardless of which specialty you're in:

- **Never use raw PKs in production code paths.** `scripts/experiments/` only. Production signs via Privy HSM (shared or per-user).
- **Never skip `INSERT_BEFORE_PLACE`** in the coordinator — at-most-once correctness gate.
- **`fill_id` shape is frozen** at `data-api:<tx>:<asset>:<side>:<ts>`. P4 will add `clob-ws:…`. Never mix schemes within one fill.
- **Idempotency is always `keccak256(target_id + ':' + fill_id)` → `client_order_id`.** No alternatives.
- **`deploy_verified: true` requires the full validation recipe**, not just `pnpm check`. See [`poly-auth-wallets`](../poly-auth-wallets/SKILL.md) for the per-tenant provisioning recipe.
