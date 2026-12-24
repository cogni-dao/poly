# bootstrap/capabilities · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @Cogni-DAO
- **Status:** stable

## Purpose

Capability factories bridging ai-tools interfaces to adapters. Creates environment-aware capability instances.

## Pointers

- [Tool Use Spec](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/tool-use.md)
- [Tools Authoring](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/guides/tools-authoring.md)

## Boundaries

```json
{
  "layer": "bootstrap",
  "may_import": ["adapters/server", "adapters/test", "shared"],
  "must_not_import": ["app", "features", "core"]
}
```

## Public Surface

- **Exports:** `createSandboxBacktestCapability()` (hosted tape backtest dispatcher/poller over `ExecdSandboxClient`, no push token, task.1791071242), `createMetricsCapability()`, `stubMetricsCapability`, `createRepoCapability()`, `stubRepoCapability`, `createWebSearchCapability()`, `createMoveMetricPorts()` (work-items `moves` baseline and readings over the metrics service, story.0033), `createCitationLinksPort()` and `readCitationLinksPage()` (the one citation-links read, task.0118), `createGithubReadVcsCapability()` (unauthenticated GitHub PR and commit reads; writes stay the `stubVcsCapability` stubs) and `createPrFactsPort()` / `resolveWorkItemsPrRepos()` (the work-item status gates' PR head and merge state and the `WORK_ITEMS_PR_REPO` pin, bug.5078), `createWalletPnlCalculator()` (node calculator `poly.wallet-pnl@1`: public Data API v2 wallet P&L, registered by `goal-metrics.ts` via `nodeCalculators`), `createMarketDeltaV2Calculator()` (node calculator `poly.market-delta@2` over the saved-rows capability aggregate, story.5031) with `createNodeAiMarketDeltaReader()` (the `node-ai` app-role reader behind @2; no grant means `metric_authority_unavailable`), `createMakerExecutionHealthCalculator()` with `createNodeAiMakerExecutionHealthReader()` (node calculator `poly.maker-execution-health@1`, task.1791071281: `cancel_pending_fill_rate_pct` and `subcent_quote_share_pct` over placement-time limit-quote cohorts of `poly_copy_trade_fills` on `getAppDb()` via `withTenantScope` as `NODE_AI_PRINCIPAL_ID`, gated by `agent_has_scope($1, 'account:read')`; `statement_timeout` 2s plus 2.5s client timer), `createDbRunwayCalculator()` (node calculator `poly.db-runway@1`: days until the database files fill a declared `capacity_gb`, headroom ÷ daily growth from `max by (database)` of `poly_db_database_bytes` and `poly_db_storage_sampled_seconds` now and at `offset 24h|168h` in one `MetricsQueryPort` call that carries the engine signal and the 64 KiB body cap; all four points must name one database (`database_mismatch` / `database_ambiguous` otherwise); headroom first (none reads 0), growth ≤ 0 reads the 3,650-day cap, a missing endpoint reads `history_unavailable`, a sample older than 20 min at either endpoint reads unavailable with `stale_sample`, task.1791071052), `createDbRunwayV2Calculator()` with `createDbRunwaySamplesReader()` (node calculator `poly.db-runway@2`, bug.5326: the same params, formula and reason markers as @1, read from Poly's own Postgres table `poly_db_storage_samples` through an injected service-pool reader (`statement_timeout` 2s plus a 2.5s acquire-and-run timer; 53300/57014 throw, so the engine records `source_failed`) in one `UNION ALL` statement of the newest sample at or before the window end and at or before the window start; a missing endpoint reads `history_unavailable`, a sample more than 20 min older than its instant reads `stale_sample`, differing databases `database_mismatch`; evidence adds `now_sampled_at` and `start_sampled_at`), `createDbStorageCalculator()` (node calculator `poly.db-storage@1`: 24h growth of the database, `max(now) - max(now offset 24h)` of `poly_db_database_bytes` through `MetricsQueryPort`; an absent end reads unavailable, task.1791071027; superseded by `poly.db-runway@1` and deleted once its row `poly-db-growth-24h` is retired)
- **Env/Config keys:** PROMETHEUS_REMOTE_WRITE_URL, PROMETHEUS_QUERY_URL, PROMETHEUS_READ_USERNAME, PROMETHEUS_READ_PASSWORD, COGNI_REPO_PATH, COGNI_REPO_ROOT, NODE_TAVILY_API_KEY via ServerEnv
- **Files considered API:** `metrics.ts`, `repo.ts`, `web-search.ts`, `work-item-moves.ts`, `citation-links.ts`, `vcs.ts`, `work-item-pr-facts.ts`, `twin-fidelity-readers.ts`

## Responsibilities

- This directory **does**: Create capability instances, handle test/prod adapter selection
- This directory **does not**: Implement transport, execute tools

## Usage

```bash
# Consumed by container.ts automatically
```

## Standards

- Test mode returns fake adapter-backed capability
- Missing config returns stub that throws

## Dependencies

- **Internal:** adapters/server, adapters/test, shared
- **External:** `@cogni/ai-tools`

## Change Protocol

- Add new capability factory when adding tools requiring I/O

## Notes

- Pattern: test mode uses fake adapter, prod requires env vars or returns stub
