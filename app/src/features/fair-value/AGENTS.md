# fair-value · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derekg1729
- **Status:** active

## Purpose

Pure, zero-I/O causal probability models `p*(S_t)`, shared `FairValueModel<TState, TParams>` contract, zero-import planner bridge payload (`toExternalFairFact`), and proper-scoring OOS calibration harness (`calibration.ts`) across Poly market verticals.

## Boundaries

```json
{
  "layer": "features",
  "may_import": [],
  "must_not_import": [
    "app",
    "adapters",
    "bootstrap",
    "contracts",
    "features/algorithms",
    "features/assignment-guards",
    "features/trading",
    "node:*"
  ]
}
```

- **Relative imports only:** `scripts/quant/sandbox_bundle_research.mjs` compiles with `tsconfigRaw: "{}"` and rejects `@/` path aliases. Use `./` relative imports only inside this directory.
- **Zero I/O & pure causality:** No `Date.now()`, `performance.now()`, `Math.random()`, `fetch`, `process.env`, `console.*`, or `node:*` imports. Every evaluation receives explicit `asOfMs`.
- **Naming standard:** Follow `poly-naming-structure-standard` — name files, exports, and `modelId`s by domain mechanism only; version lives strictly in `modelSemver`.
- **Anti-false-kill rail:** `calibration.ts` emits only `MODEL_BEAT_MARKET`, `UNPROVEN`, or scoped `BASELINE_REJECTED`; never emit `PARKED` or `DOMAIN_KILLED`.

## Public Surface

- `index.ts` re-exports `contract.ts`, `math.ts`, `crypto-distribution-model.ts`, `weather-metar-distribution-model.ts`, `negrisk-parity-model.ts`, `sports-game-state-model.ts`, `calibration.ts`, and frozen `FAIR_VALUE_MODEL_REGISTRY`.
