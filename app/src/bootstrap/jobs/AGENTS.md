# bootstrap/jobs · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft
- **Last reviewed:** 2026-12-17

## Purpose

Job modules that wire business logic to the application container for ops-triggered tasks (CLI and internal routes). Each job acquires an advisory lock, resolves dependencies from the container, and delegates to a service function.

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

### Feature wiring exception

The feature import restriction above has two exceptions under the [bootstrap composition rules](../AGENTS.md).

- `market-maker-quote.job.ts` may use the public exports of `@/features/algorithms`, `@/features/algorithms/market-maker`, `@/features/algorithms/market-maker/runtime` and `@/features/trading` to resolve configuration identity and wire the session, ledger and runtime.
- `order-reconciler.job.ts` may use the public exports of `@/features/trading` to wire receipt recovery and settlement.

Both jobs delegate trading decisions and accounting rules to features. Imports of planner internals remain forbidden.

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
- `db-storage-telemetry.job.ts` (task.1791071027): leader-only, every 10 min, one catalog-only transaction on the service pool (`statement_timeout` 5s) that sets the `poly_db_*` gauges (incl. heap and TOAST vacuum evidence, bug.5113, and `poly_db_storage_sampled_seconds`, the last successful sample time that `poly.db-runway@1` checks for freshness, task.1791071052). SQL and shaping live in `adapters/server/db/storage-telemetry.ts`. Read [poly-storage-retention](https://poly.cognidao.org/knowledge/poly-storage-retention) before changing it
- `position-gap-lineage-retention.job.ts` (task.1791071028): leader-only, every 5 min, expires unreferenced Position-gap lineage (service and SQL in `features/algorithms/copy-trade/runtime/position-gap-lineage-retention.ts`). Outputs: `poly.db_retention.{pruned,dry_run,skipped,failed}` events. Each account's replay-sample hour cursor and its last reset time persist in `poly_retention_hour_cursors`, written in each hour batch's transaction, so a restart or deploy resumes from the stored hour; the cursor resets once a day from the stored reset time (bug.5125). In delete mode each tick also advances a window-check walk over every account (restarted at most daily); only a complete walk sets `poly_db_retention_eligible_over_7d{database}` and `poly_db_retention_walk_completed_seconds{database}` (task.1791071055). Read [poly-storage-retention](https://poly.cognidao.org/knowledge/poly-storage-retention) before changing it

## Dependencies

- **Internal:** `@cogni/scheduler-core`, `@/bootstrap/container`, `@/adapters/server`, `@/shared/config`, `@/shared/constants`
- **External:** `drizzle-orm` (sql template tag)

## Change Protocol

- Update this file when adding new job modules
- Bump **Last reviewed** date

## Notes

- Job files are exempted from `no-internal-adapter-imports` and `no-service-db-adapter-import` dep-cruiser rules
