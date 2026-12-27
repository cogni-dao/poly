# bootstrap/jobs · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft

## Purpose

Job modules that wire business logic to the application container for ops-triggered tasks (CLI and internal routes). Each job acquires an advisory lock, resolves dependencies from the container, and delegates to a service function.
- `fills-unresolved-report.job.ts` (task.1791071195): leader-only, first run 75 s after leadership then hourly, three separate read-only transactions on the service pool (`statement_timeout` 5s each) that log `poly.fills_unresolved.report`: the `poly_copy_trade_fills` status mix and statistics, the plan of the exact order-reconciler statement, and the count of rows matching the unresolved predicate, one code per step. Reads only; refuses nothing.

## Pointers

- [Bootstrap AGENTS.md](../AGENTS.md)
- [Governance Scheduling Spec](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/governance-scheduling.md)

## Boundaries

```json
{
  "layer": "bootstrap",
  "may_import": ["bootstrap", "ports", "adapters/server", "shared", "types"],
  "must_not_import": ["app", "features", "core", "contracts"]
}
```

## Public Surface

- **Exports:** `runGovernanceSchedulesSyncJob()`
- **CLI (if any):** none; the app invokes the job directly at boot
- **Files considered API:** `syncGovernanceSchedules.job.ts`

## Ports (optional)

- **Uses ports:** `ScheduleControlPort`, `ExecutionGrantUserPort`
- **Implements ports:** none

## Responsibilities

- This directory **does**: Acquire advisory locks, resolve container deps, call service functions
- This directory **does not**: Contain business logic, expose HTTP routes, manage process lifecycle

## Standards

- Jobs use PostgreSQL advisory locks for single-writer safety. Governance sync uses native Drizzle transactions and nonblocking transaction locks; all service callbacks use the lock-owning transaction. Native completion owns cleanup. The bounded local prune preflight precedes effects; sovereign sync never triggers operator-owned ledger collection. Native failures propagate. Read [governance-schedule-sync](https://node-template.cognidao.org/knowledge/governance-schedule-sync) before changing these boundaries.
- Jobs import services from `@cogni/scheduler-core`, not from features
- `db-storage-telemetry.job.ts` (task.1791071027): leader-only, every 10 min, one catalog-only read transaction on the service pool (`statement_timeout` 5s) that sets the `poly_db_*` gauges (incl. heap and TOAST vacuum evidence, bug.5113, and `poly_db_storage_sampled_seconds`, the last successful sample time that `poly.db-runway@1` checks for freshness, task.1791071052). Each successful sample is then persisted as one `poly_db_storage_samples` row (own transaction, `statement_timeout` 2s, rows older than 14 days deleted; a failure logs `poly.db_storage.sample_persist_failed` and never crashes) by `adapters/server/db/storage-samples.ts`; that table is the source of `poly.db-runway@2` (bug.5326). Catalog SQL and shaping live in `adapters/server/db/storage-telemetry.ts`. Read [poly-storage-retention](https://poly.cognidao.org/knowledge/poly-storage-retention) before changing it
- `decisions-retention-report.job.ts` (task.1791071201): leader-only, hourly, one read-only transaction on the service pool (`statement_timeout` 5s) that logs `poly.db_retention.decisions_report` (24 h of `poly_copy_trade_decisions` by algorithm and outcome with stored bytes, and the maker skipped rows a delete would remove). A dry run in every environment; deletes nothing.
- `position-gap-lineage-retention.job.ts` (task.1791071028): leader-only, every 5 min, expires unreferenced Position-gap lineage (service and SQL in `features/lineage-retention/position-gap-lineage-retention.ts`). Outputs: `poly.db_retention.{pruned,dry_run,skipped,failed}` events. Each account's replay-sample hour cursor and its last reset time persist in `poly_retention_hour_cursors`, written in each hour batch's transaction, so a restart or deploy resumes from the stored hour; the cursor resets once a day from the stored reset time (bug.5125). In delete mode each tick also advances a window-check walk over every account (restarted at most daily); only a complete walk sets `poly_db_retention_eligible_over_7d{database}` and `poly_db_retention_walk_completed_seconds{database}` (task.1791071055). Read [poly-storage-retention](https://poly.cognidao.org/knowledge/poly-storage-retention) before changing it
- `wallet-rewards-sync.job.ts` (task.1791071340): leader-only, hourly check (daily `00:05Z` freshness gate) syncing public Polymarket Data API v2 `type=REWARD` payouts for `kind = 'privy_live'` wallets (plus 7d revoked tail) into `poly_wallet_rewards_payouts` and contiguous watermarks in `poly_wallet_rewards_sync_state` via `getServiceDb()`.

## Dependencies

- **Internal:** `@cogni/scheduler-core`, `@/bootstrap/container`, `@/adapters/server`, `@/shared/config`, `@/shared/constants`
- **External:** `drizzle-orm` (sql template tag)

## Change Protocol

- Update this file when adding new job modules
- Bump **Last reviewed** date

## Notes

- Job files are exempted from `no-internal-adapter-imports` and `no-service-db-adapter-import` dep-cruiser rules
