# algorithms · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** active

## Purpose

Plugin home for every Poly trading algorithm family (`market-maker/`, `late-settle/`, `rewards-maker/`, `metar-lock/`). Each family isolates its pure zero-I/O planner (`planner/`), pure contract/schema registration (`definition.ts`, `control.ts`, pure `index.ts`), and runtime orchestration (`runtime/`) behind `AlgorithmDefinition` + `AlgorithmPlugin` in `contract.ts` / `registry.ts`.

## Pointers

- **Required gate:** any design, implement or review here runs [poly-algorithm-principles-expert](https://poly.cognidao.org/knowledge/poly-algorithm-principles-expert) (component split) and [poly-quant-expert](https://poly.cognidao.org/knowledge/poly-quant-expert) (quant vocabulary, entry indicators, build/condition principles, evaluation metrics). Design and review artifacts record the review rows and quant pillars/invariants they name. Algorithm, market selector and assignment guard are separate components; a change lives in exactly one, plus wiring.
- [Poly algorithm contract](https://poly.cognidao.org/knowledge/poly-algorithm-contract)
- Sibling layers: [../trading/AGENTS.md](../trading/AGENTS.md), [../capability-plane/AGENTS.md](../capability-plane/AGENTS.md)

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

- **Pure root & pure family barrels:** `index.ts`, `contract.ts`, `registry.ts`, `<family>/index.ts`, `<family>/definition.ts`, `<family>/control.ts`, and `<family>/planner/**` perform zero I/O and never import `runtime/`, `features/trading/`, DB, env, or clocks.
- **No cross-family imports:** `<familyA>/` never imports `<familyB>/`.
- **Flat maker planner:** `market-maker/planner/` contains only the three pure files (`input-split.ts`, `plan.ts`, `stale-bids.ts`) with `./*` relative imports only. `MARKET_MAKER_PLANNER_DIGEST` is one git tree hash over these files plus `selectors/market-ranker/rules/*.ts`, keyed by file name (story.5052).
- **Market selectors:** `selectors/` is the one non-family directory ([market-selector-contract](https://poly.cognidao.org/knowledge/market-selector-contract)). Selector files are pure and import no family; `rules/` stays flat with relative imports only. Code outside `selectors/` imports only the `selectors` barrel.
- **Runtime isolation:** `<family>/runtime/` calls `evaluateAlgorithm()` (or composes the contract's exported pieces, as the maker does) and injects ports / `@/features/trading` (never `@/adapters/*`, `@/bootstrap/*`, `@/app/*`).

## Public Surface

- **Pure barrel (`@/features/algorithms`):** `ALGORITHM_PLUGINS`, `ALGORITHM_DEFINITIONS`, `evaluateAlgorithm()`, the contract pieces it composes (`deriveAssignmentIds()`, `splitValidatedInput()`, `deriveInputSnapshot()`, `buildLineage()`, `decideValidated()`, `invalidInputDecision()`), `hashCanonical()`, `getAlgorithmPlugin()`, `getAlgorithmControlDescriptor()`, `POLY_ALGORITHM_IDS`, `ALGORITHM_FAMILY_IDS`, `AlgorithmDefinition`, `AlgorithmPlugin`, `AlgorithmControlDescriptor`, pure config schemas/defaults.
- **Pure family barrels (`@/features/algorithms/<family>`):** Pure definition, `control` descriptor, schemas, defaults, and pure helper types.
- **Runtime family barrels (`@/features/algorithms/<family>/runtime`):** Family tick loops, pipelines, actors, lane runners, and control runtimes/stores/recovery.
- **Production twin (`@/features/algorithms/market-maker/twin`):** Pure version key (`algorithm_id`, `planner_digest`, entry-config hash) plus `policy_hash`, the public stamp builder, the follower plan and the skew fold ([production-twin](https://poly.cognidao.org/knowledge/production-twin), task.1791071152). Stays outside `planner/`.

## Invariants

- **ALGORITHM_DEFINED_ONCE** — Every family registers in `ALGORITHM_PLUGINS` (`registry.ts`) and declares its `AlgorithmControlDescriptor` (`control.ts`).
- **REGISTRY_IS_THE_ONLY_PLANNER_SEAM** — Runtimes evaluate decisions via `evaluateAlgorithm()` or the contract's exported pieces (`deriveAssignmentIds()`, `deriveInputSnapshot()`, `decideValidated()`). Raw planners (`planLateSettle`, `planTwoSidedQuotes` outside the `frameCancels` pre-check) stay behind `definition.ts`.
- **TRADING_IS_GENERIC** — `features/trading/` never imports `features/algorithms/`.
- **NO_COPY_FAMILY** — the families are exactly `market-maker`, `late-settle`, `rewards-maker` and `metar-lock`; a copy-trade family cannot be re-registered without failing `algorithm-plugin-contract.test.ts` (task.1791071283). Old `poly.copy-mirror.*` ids stay readable in stored rows only (`LEGACY_COPY_MIRROR_ALGORITHM_IDS`).
- **ENFORCED_IN_CI** — `app/tests/meta/algorithm-plugin-contract.test.ts` parses the TypeScript AST in the CI `unit` lane to enforce plugin layout, purity, barrel isolation, and `TRADING_IS_GENERIC`.
