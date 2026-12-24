# lineage-retention · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** active

## Purpose

Expires stored algorithm lineage (`poly_position_gap_runs`, `poly_algorithm_input_snapshots` and their dependents) that no decision or fill references any more, and dry-runs the same walk so a human reads the numbers before delete mode. SQL only. Nothing here plans, places or cancels an order. The tables and old rows stay readable; this slice only trims unreferenced lineage (task.1791071283 moved it out of the deleted copy-trade family).

## Pointers

- [poly-storage-retention](https://poly.cognidao.org/knowledge/poly-storage-retention)
- [poly-code-placement](https://poly.cognidao.org/knowledge/poly-code-placement)
- Job: [../../bootstrap/jobs/position-gap-lineage-retention.job.ts](../../bootstrap/jobs/position-gap-lineage-retention.job.ts)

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

- Imports only `@cogni/db-client`, `drizzle-orm`, `@cogni/poly-market-provider` (logger type) and `shared/`. Never `features/algorithms/` or `features/trading/`.

## Public Surface

- **Exports (`index.ts`):** `runPositionGapLineageRetentionTick`, `createLineageRetentionStore`, `retentionModeFor`, `pruneUnreferencedPositionGapLineage`, the dry-run walk (`newDryRunWalk`, `advanceDryRunWalk`, ...), and the retention constants.
- **Routes (if any):** none

## Invariants

- **SQL_ONLY** — no planner, executor or venue imports.
- **NO_DROP** — rows are deleted by age and reference; tables are never dropped here.
