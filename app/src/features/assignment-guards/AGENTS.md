# assignment-guards · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** active

## Purpose

Loss and capital stops of one algorithm assignment (story.5046), decided above the algorithm. A runtime asks the guard once per interval whether it may admit markets and obeys its halt. No algorithm, planner or market selector computes risk.

## Pointers

- [Assignment guard design](https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate)
- [Poly algorithm contract](https://poly.cognidao.org/knowledge/poly-algorithm-contract)
- **Required gate:** any design, implement or review here runs [poly-algorithm-principles-expert](https://poly.cognidao.org/knowledge/poly-algorithm-principles-expert). Design and review artifacts record the review rows it names. Algorithm, market selector and assignment guard are separate components; a change lives in exactly one, plus wiring.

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

- Imports `@/features/trading` for ledger row types only; never imports `@/features/algorithms`.

## Public Surface

- `createAssignmentRiskGuard()` — the halt state machine over one injected risk read.
- `createAssignmentRiskReader()` — one reading from the tenant ledger and Gamma marks.
- Pure: `measureAssignmentRisk()`, `assignmentRiskStop()`, `slotCapacityUsd()`, `guardNightStartMs()`.

## Invariants

- **SAME_SEMANTICS** — thresholds, readings, stop order and log lines are those the maker lane enforced before story.5046.
- **NO_BLEED** — no guard field enters an algorithm or selector config or type.
- **FAIL_CLOSED** — a missing or failing reader admits nothing; running sessions keep quoting through failures 1 to 9, and ten failed reads in a row halt (bug.5263).
- **ONE_HALT_OWNER** — only the guard decides a halt.
