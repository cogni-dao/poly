# trading · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft

## Purpose

Generic Polymarket placement + order-ledger substrate. Every path that places an order on behalf of the operator wallet routes through this layer: the agent-callable `core__poly_place_trade` tool, the autonomous mirror-coordinator, and the future P4 WS ingester. Survives every phase — not scaffolding, not copy-trade-specific.

## Pointers

- [Phase 1 spec](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-copy-trade-execution.md)
- [Root poly node AGENTS.md](../AGENTS.md)
- Sibling layers: [../algorithms/AGENTS.md](../algorithms/AGENTS.md), [../wallet-watch/AGENTS.md](../wallet-watch/AGENTS.md)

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

`trading/` is intentionally siloed from `algorithms/` and `wallet-watch/` — it does not know what calls it. Algorithm runtimes under `features/algorithms/` import `trading/`, never the reverse. The `features/algorithms` + `features/wallet-watch` no-import rule is enforced by `app/tests/meta/algorithm-plugin-contract.test.ts` and the `TRADING_IS_GENERIC` invariant below.

## Public Surface

- **Exports (executor):** `createClobExecutor(deps) → ClobExecutor`, `ClobExecutorDeps`, `CLOB_EXECUTOR_METRICS`.
- **Exports (order ledger root):** `createOrderLedger(deps) → OrderLedger`, `OrderLedgerDeps`. Root carries `forTenant(ctx: TenantContext) → TenantOrderLedger` PLUS every legacy method kept for back-compat (`snapshotState(target_id, billing_account_id)` — `@deprecated`, bug-fixed but use forTenant instead — `insertPending`, `recordDecision`, `markOrderId`, `markError`, `markCanceled`, `updateStatus`, `markSynced`, `listRecent`, `listTenantPositions`, `listOpenOrPending`, `markPosition*`, `syncHealthSummary`, `findStaleOpen`). task.5012 migrates the legacy surface onto `TenantOrderLedger` (or names the explicitly cross-tenant ops as such and keeps them on root).
- `TenantOrderLedger.claimPending` returns insertion ownership only after the outer RLS transaction commits; errors and conflicts grant no dispatch authority. `readOperation(target_id, fill_id)` reads the exact tenant PK under RLS. Legacy insertion callers retain their return behavior.
- **Delayed fill accounting (bug.5167):** `FillAccountingPending`, `MakerExposureSnapshot`, `advanceFillAccountingPending`, `parseFillAccountingPending`, `withSessionFillSnapshot` and `pendingAccountingFill` are exported through this barrel. Paired `marketExposureSnapshot` / `readMakerMarketExposureSnapshot` reads supply aggregate rows, exact contributions and durable markers together. `pending-order-recovery.ts` owns `recoverPendingOrderAccounting` and `preparePendingOrderReceipt`; bootstrap injects venue, ledger and clock. Resolution compares `expectedPending` against the locked durable marker; successful equivalent retries never recreate a cleared marker.
- **Exports (tenant-scoped ledger):** `TenantOrderLedger` — closure over the `TenantContext` exposing the v0 mirror-pipeline surface with no tenant args: `snapshotState(target_id)`, `cumulativeIntentForMarketToken(market_id, token_id)`, `markReceipt(target_id, fill_id, receipt)` (exact ledger PK + expected client id; shared normal accounting under tenant RLS), `insertPending(input)` (drops `billing_account_id` + `created_by_user_id` — stamped from `ctx`), `hasOpenForMarket({target_id, market_id, token_id})`, `findOpenForMarket({target_id, market_id, token_id})`, `recordDecision(input)` (drops tenant fields). API-route + reconciler methods land on this surface in task.5012 Phase 2.
- **Exports (quote session, task.1791071054):** `startQuoteSession(deps)` — one serial session per market over an injected decision, ledger and venue: cancel then replace, one unresolved order per (token, level), decision row only on plan change, fail-safe withdrawal, `stop()` cancels every owned order. Its venue port returns the cancel outcome; anything other than an affirmative `canceled` receipt (`not_found`, `not_canceled`, `unconfirmed`) reads the order before a terminal ledger write, and own fills reach the next decision as `ownFills` (overlay: `withSessionFills`). `TenantOrderLedger.marketExposure(market_id)` is its per-market exposure read. `TenantOrderLedger.algorithmExposureSince({ algorithm_id, since })` sums one algorithm's executed fills by (market, token) since a time, position-terminal rows included (the market-maker canary's loss stop, task.1791071078). `findStaleOpen` skips `SELF_MANAGED_QUOTE_ALGORITHM_ID` open rows younger than `SELF_MANAGED_SWEEP_AFTER_MINUTES` (10).
- **Ledger timing and reads off the drain (task.1791071087):** `ledger-timing.ts` — every quote-session ledger operation logs one `poly.quote_session.ledger_timing` line (`op`, `outcome`, `ledger_ms`, per pool `<pool>_db_{wall,wait,exec}_ms`, pool app | trading | service); the ledger records each pool's time into the open op record. The session's optional `refreshAccount` (the exposure read) and its open-row resync run on the 15 s timer beside the drain; the session is admitted after the first account read, and a resync drops only orders acked before the read started.
- **Quote family on the trading pool (task.1791071088):** root `insertQuotePending` (one INSERT, explicit tenant and mode, `SELF_MANAGED_QUOTE_ALGORITHM_ID` only) and `writeDecisionBatch` (one account's snapshots and decision rows in one statement); `decision-batch-writer.ts` is the one-per-process writer (flush every 100 ms or 50 rows, `maxPendingRows` 500 bound across queued + in-flight rows, `stop()` drains and rejects post-stop writes, one statement per billing account, a failed statement rejects only its rows). The quote session awaits the flush holding its row or snapshot before its pending insert (replaces DECISION_IN_FIRST_INSERT).
- **Cancel latency (task.1791071079):** every venue cancel of a quote session logs one `poly.quote_session.cancel_timing` line (book frame to cancel ack, with queue, decision, venue, order-read and ledger split, and `still_owned`). `cancel-latency.ts` is pure and import-free: `selectCancelLatencySamples` keeps stale-quote cancels of ONE build (`implementation_revision`, stamped by the maker job's logger), and `summarizeCancelLatency` gives n, p50, p95 (newest 50, null under 20, a failed cancel counts as censored). It is a measure only; the offset h is the planner's. `scripts/quant/cancel-latency-read.ts --build-sha <sha> --since <flight ready time>` prints the read.
- **Token-scoped resting reads:** both root and tenant `hasOpenForMarket` / `findOpenForMarket` require exact `token_id`; `OpenOrderRow.token_id` projects durable asset identity. Only tenant `findOpenForMarketSafetyCancellation` permits explicit market-wide unsupported-configuration cleanup.
- **Exports (types):** `TenantContext` (`{billing_account_id, created_by_user_id}` — the envelope every tenant-scoped op closes over), `TenantScopedInsertPendingInput`, `TenantScopedRecordDecisionInput`, `QuotePendingInput`, `DecisionBatchRow`, `DecisionRowWriter`, `DecisionBatchWriter`, `DecisionBatchWriterDeps`, `LedgerRow` (includes `synced_at` + `position_lifecycle`), `LedgerStatus`, `LedgerPositionLifecycle`, `LedgerMode`, `StateSnapshot` (carries `position_aggregates: PositionIntentAggregate[]`), `PositionIntentAggregate` (generic per-(market_id, token_id) intent aggregate — vocabulary stays inside trading, mirror semantics overlay lives in `@/features/algorithms/copy-trade`), `UpdateStatusInput`, `ListOpenOrPendingOptions`, `SyncHealthSummary`, `OpenOrderRow`, `MarketExposureRow`, `AlgorithmExposureRow`, `LedgerCancelReason`, `AlreadyRestingError`, `TenantBinding` (still used internally by the legacy root input types).

- **Reservation readers:** `isLedgerRestingOrder`, shared recovery, resting lookups and atomic capacity queries use order evidence independently of holding lifecycle. `NonExecutionProof` permits explicit venue rejection alongside grant denial and pre-dispatch retirement; absent order IDs never prove nonexecution.

- **Terminal observations:** `finalCancellationObservation()` normalizes authenticated exact-order cancellation receipts; `ledgerFinalCancellationUsdc()` validates the saved contract. `markOrderId({ observation: "venue_get_order", ... })` persists it separately from positive fill accounting. `markCanceled({ confirmed_cancel })` records `VenueCancelFinalObservation` (`source: "venue_cancel"`, `fill_evidence: "paper_order_receipt"`) strictly for paper `204` receipts (serialized with zero partial fills under the sidecar lock); live cancel acks record `maker_cancel_ack` (`venue_cancel_ack`) and resolve via settled trade history (`order-reconciler.job.ts` / `maker-stop-recovery.ts`), never skipping fill checks. Invalid authenticated terminal accounting rejects the write. Receipt writes and status updates cannot replace an existing order ID. Unknown fills retain recovery ownership; zero never erases acquired shares. `tradeHistoryZeroObservation()` (source `venue_trade_history`, evidence `clob_order_trades_zero`) is the only zero-execution proof for a live order answering `not_found`.

## Invariants

- **TRADING_IS_GENERIC** — files in this slice MUST NOT import `features/algorithms/` or `features/wallet-watch/`. Vocabulary is "order," "intent," "receipt," "ledger." Never "target," "mirror," "fill-observation."
- **EXECUTOR_SEAM_IS_PLACE_ORDER_FN** — the executor takes a `placeOrder(intent) => receipt` function, not an adapter instance. Mock seam for tests + future WS consumer.
- **NO_STATIC_CLOB_IMPORT** — no static import of `@polymarket/clob-client` or `@privy-io/node`. Only `bootstrap/capabilities/poly-trade.ts::buildRealAdapterMethods` dynamically imports those.
- **INSERT_BEFORE_PLACE** _(order-ledger consumers)_ — callers that use the ledger with the mirror-coordinator MUST call `insertPending` before `placeIntent` and `markOrderId` after. The ledger itself is ordering-agnostic; the invariant is the coordinator's responsibility.
- **TENANT_SCOPED_OPS_REQUIRE_CTX** _(bug.5022)_ — the canonical entry point for tenant-scoped reads + writes is `OrderLedger.forTenant(ctx: TenantContext) → TenantOrderLedger`. Methods on `TenantOrderLedger` close over the tenant so callers cannot accidentally cross-pollinate state. New mirror algorithms MUST go through `forTenant(ctx)`; root legacy methods are `@deprecated` and migrate in task.5012.
- **TENANT_FILTER_IN_EVERY_SNAPSHOT_QUERY** _(bug.5022)_ — every SQL read/write that touches `poly_copy_trade_{fills,decisions}` filters explicitly on `billing_account_id`. Even legacy root methods carry this filter (back-compatible bug fix).
- **FORTENANT_RUNS_UNDER_RLS** _(bug.5022)_ — every method on the `TenantOrderLedger` returned by `OrderLedger.forTenant(ctx)` runs inside `withTenantScope(appDb, ctx.created_by_user_id, ...)`. This covers all 6 v0 methods — 4 reads (`snapshotState`, `cumulativeIntentForMarketToken`, `hasOpenForMarket`, `findOpenForMarket`) AND 2 writes (`insertPending`, `recordDecision`). Postgres RLS on `poly_copy_trade_{fills,decisions}` is the runtime backstop: even if a query forgets the explicit `eq(billingAccountId, ...)` filter, the DB layer strips rows owned by another `created_by_user_id`. `insertPending`'s advisory_xact_lock cap path nests under withTenantScope's tx as a SAVEPOINT — same atomicity as the legacy root path.
- **CROSS_TENANT_OPS_NAMED_EXPLICITLY** _(bug.5022)_ — `findStaleOpen` (TTL sweeper), `syncHealthSummary`, `listLiveFillsMissingFeeProvenance`, `recordLiveFillFeeProvenance`, and `recordLiveFillFeeProvenanceRetry` (bug.5162 leader-only self-healing provenance reconciler) are explicitly cross-tenant by design; all stay on root `OrderLedger`. New cross-tenant ops require an explicit design callout in `https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md`.
- **CAP_COUNTS_REALIZED_ON_CANCEL** _(bug.5050)_ — Unresolved orders reserve the intent envelope across every holding lifecycle. Only validated exact-order final cancellation releases the unfilled reservation. Finished orders count acquired cost until holding closure. A STALE_RESTING_CANCEL_REPLACE on a partially-filled order leaves the realized shares in our wallet past the order's terminal state; the cap must reflect that exposure or follow-on placements leak past `max_market_intent_usdc`. The SQL CASE in `order-ledger.ts` and the helper `ledgerCountedIntentUsdc` in `ledger-lifecycle.ts` MUST stay in sync. Per `CAP_IS_PER_TOKEN_ID` (bug.5004) the sum is also scoped to `attributes->>'token_id'`. An unresolved `fill_accounting_pending` marker retains the order envelope across terminal order statuses and holding lifecycles, including a concurrent final zero-cancel proof. SQL `unresolvedOrder` and lifecycle helpers must apply this exception before releasing reservations.
- **BOUNDED_METRIC_RESULT** — the executor's `result` label is one of `{ok, rejected, error}`.

## Responsibilities

- Own the Polymarket CLOB executor (structured logs + metrics wrapper around an injected `placeOrder`).
- Own the order-ledger read/write surface over `poly_copy_trade_fills` + `poly_copy_trade_decisions` (table rename deferred to P2).
- Expose `forTenant(ctx).snapshotState(target_id)` returning `StateSnapshot` data so the coordinator doesn't SELECT directly. The compiler steers callers to construct a `TenantContext` first; every query inside the adapter carries an explicit `eq(billingAccountId, ...)` filter. (bug.0438 dropped the kill-switch read; only cap counters + dedup keys remain.)

## Notes

- **DB clients:** `appDb` (RLS-enforced `app_user` role) for every method on the `TenantOrderLedger` (reads AND writes) — wrapped in `withTenantScope(appDb, ctx.created_by_user_id, ...)` so Postgres RLS is the structural floor for tenant isolation. `serviceDb` (BYPASSRLS) still serves: (a) the legacy root snapshotState path (back-compat, carries explicit filter; task.5012 migrates the remaining non-mirror callers), (b) COID-keyed mutations (`markOrderId`, `markError`, `markCanceled`, `updateStatus`, `markSynced`) — they update by `client_order_id` with `WHERE client_order_id = $coid` and no tenant filter, so they're BYPASSRLS-by-default. Today's safety rests on convention (COIDs are hash-deterministic from `(billing_account_id, target_id, fill_id)` and flow only from prior `insertPending` results, never user input) — NOT structural enforcement. task.5012 migrates these to ctx-stamped writes under withTenantScope, (c) the explicitly cross-tenant ops (`findStaleOpen`, `listOpenOrPending`, `syncHealthSummary`) — by design. Roles enumerated in `OrderLedgerDeps`.
- **Single-tenant boundary:** the executor doesn't know about wallets or tenants — the `placeOrder` seam is passed in by `bootstrap/capabilities/poly-trade.ts` which holds the `HARDCODED_WALLET_SECRETS_OK` isolation.
- **Extension points:** adding SELL support, adding a paper adapter route, or adding a cancel-order executor all live here. Adding multi-tenant wallet-keyed placement is a `bootstrap/` concern, not a trading-layer concern. **New tenant-scoped reads or writes MUST go on `TenantOrderLedger`, never the root.**
