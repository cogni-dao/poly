# bootstrap/jobs · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** draft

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
- `db-storage-telemetry.job.ts` (task.1791071027): leader-only, every 10 min, one catalog transaction on the service pool (`statement_timeout` 5s) that sets the `poly_db_*` gauges, plus a one-shot sampled label-key census (key counts only, `adapters/server/db/label-key-census.ts`). SQL and shaping live in `adapters/server/db/storage-telemetry.ts`. Read [poly-storage-retention](https://poly.cognidao.org/knowledge/poly-storage-retention) before changing it
- `projection-plan-sampler.job.ts` (task.1791071032): leader-only, production and candidate-a only, every 2 hours, one `EXPLAIN (ANALYZE, BUFFERS)` of one portfolio-snapshot statement per run in a read-only service-pool transaction (10 s per statement). Skips when the database is over 195 GB (or its size cannot be read) or the previous run failed. Statements and plan shaping live in `features/wallet-analysis/server/projection-plan-sampler.ts`. Read [poly-position-label-reads](https://poly.cognidao.org/knowledge/poly-position-label-reads) before changing it

## Dependencies

- **Internal:** `@cogni/scheduler-core`, `@/bootstrap/container`, `@/adapters/server`, `@/shared/config`, `@/shared/constants`
- **External:** `drizzle-orm` (sql template tag)

## Change Protocol

- Update this file when adding new job modules
- Bump **Last reviewed** date

## Notes

- Job files are exempted from `no-internal-adapter-imports` and `no-service-db-adapter-import` dep-cruiser rules
