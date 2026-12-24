# db · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** stable

## Purpose

Database client singletons and tenant-scoping helpers for PostgreSQL access. App-role (`getAppDb`) and service-role (`getServiceDb`) singletons are in separate files to enable dependency-cruiser enforcement of BYPASSRLS isolation.
- **Unresolved-orders read report (`fills-unresolved-report.ts`, task.1791071195):** facts, `EXPLAIN (FORMAT JSON)` (no ANALYZE) of `buildUnresolvedOrdersQuery` (the one statement of the order reconciler's cross-tenant read, in `shared/db/order-ledger-predicates.ts`), and an exact-predicate count, each its own READ ONLY transaction with a 5 s timeout so a 57014 in one cannot abort another. Driven by `bootstrap/jobs/fills-unresolved-report.job.ts`.

## Pointers

- [Database schema](../../../shared/db/schema.ts)
- [Drizzle configuration](../../../../../../drizzle.config.ts)

## Boundaries

```json
{
  "layer": "adapters/server",
  "may_import": ["adapters/server", "ports", "shared", "types"],
  "must_not_import": ["app", "features", "core"]
}
```

## Public Surface

- **Exports (via `client.ts` barrel):** `Database` type, `getAppDb()`, `setTenantContext`, `withTenantScope`
- **Exports (via `drizzle.service-client.ts`, NOT in barrel):** `getServiceDb()` (service-role singleton, BYPASSRLS). Only `src/auth.ts` and `src/bootstrap/container.ts` may import this (enforced by depcruiser `no-service-db-adapter-import` rule).
- **Doltgres:** `doltgres/work-items-adapter.ts` implements the durable work-item query/command plane and is wired only from the bootstrap container.
- **Selector timing:** `selector-timing.ts` exports `createSelectorConnectionScope(pool)` for bootstrap injection; leases the existing pool and never creates one.
- **Env/Config keys:** `DATABASE_URL`, `DATABASE_SERVICE_URL`
- **Files considered API:** `client.ts` (safe barrel), `drizzle.service-client.ts` (restricted)
- **Storage telemetry (`storage-telemetry.ts`):** catalog-only SQL + pure shaping + `poly_db_*` gauge publication, driven by `bootstrap/jobs/db-storage-telemetry.job.ts` on the service pool. Catalog-only and read-only; reads no user table. **Sample persist (`storage-samples.ts`, bug.5326):** after each successful sample, its own short transaction (`statement_timeout` 2s) inserts one `poly_db_storage_samples` row and deletes rows older than 14 days; the only writer of that table, the source of `poly.db-runway@2`.
- **Twin replay orders (`twin-replay-orders.ts`, task.1791071199):** service-pool batched idempotent upsert (`final` never reverts to `pending`) and bounded `ctid` retention delete (28 days) for `poly_twin_replay_orders`, the source of `poly.twin-fidelity@1`.
- **Decision-retention dry run (`decisions-retention-report.ts`, task.1791071201):** one bounded read-only transaction (5 s): the last 24 h of `poly_copy_trade_decisions` by algorithm and outcome with stored bytes, and the maker `skipped` rows older than 14 days a delete would remove (snapshot-exists and newest-budget-row rows kept). Mode is `dry_run` in every environment; it deletes nothing. Driven by `bootstrap/jobs/decisions-retention-report.job.ts`.

## Responsibilities

- This directory **does**: Provide configured database singletons (`getAppDb`, `getServiceDb`) and tenant-scoping helpers for other adapters
- This directory **does not**: Contain business logic or table operations
- This directory **enforces**: BYPASSRLS isolation — `getServiceDb` is NOT in the barrel, requiring direct import from `drizzle.service-client.ts` with depcruiser allowlisting

## Usage

Minimal local commands:

```bash
pnpm test tests/component/db/
pnpm db:migrate
```

## Standards

- Uses Drizzle ORM for type-safe database access
- Connection pooling and transaction support
- Migration management through Drizzle

## Dependencies

- **Internal:** shared/db (schema), shared/env (serverEnv), `@cogni/db-client` (app factory), `@cogni/db-client/service` (service factory)
- **External:** drizzle-orm, postgres

## Change Protocol

- Update this file when **Exports** or **Env/Config** change
- Bump **Last reviewed** date
- Ensure component tests pass

## Notes

- Contains migration files in migrations/ subdirectory
- Shared by all database adapters (accounts, etc.)

App-role pool defaults to one connection per process; explicit `DB_POOL_MAX` overrides remain authoritative. Construction emits registered `adapter.db_pool.configured` metadata with requested/effective maximum and PID, never DSNs. The operator catalog `runtimePoolLimits` is the pool authority: injected `DB_SERVICE_POOL_MAX`/`DB_READ_POOL_MAX` are used exactly (declared service + read + leader). With none injected (candidate-a/preview, shared tier service role 4) the defaults are service 1 + read 1 + leader 1 = 3, one spare, bounded by `DB_SERVICE_ROLE_BUDGET` (default 3); app `DB_POOL_MAX`=1. `service-role-budget.ts` is the pure resolver; each pool logs `adapter.db_pool.configured` with declared vs effective max. Blue/green overlap is operator bug.5645. The old 4 + 2 + 1 = 7 defaults caused SQLSTATE 53300 (bug.5064).
