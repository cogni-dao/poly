# Preview paper experiments

Use only with a reviewed preview build that includes enrollment and containment. Before start, verify capacity, paper-sidecar readiness, post-only rejection and exact token identity. The runner checks the build, leader observation, paper account, grant, enrollment, frozen config and both public books. An observed control stop alone does not prove venue cancellation; compare owned venue orders and ledger receipts. Unknowns block a successful proof.

Create a mode-0700 private directory outside the repository. Create a private draft JSON with the fields below, replacing all example values with the selected event and reviewed build. The condition, token IDs, version, config, stop policy and deadline are frozen per owner; use a different alias and owner for each arm. Select a deadline within 24 hours. The example is illustrative, not a recommended trading configuration:

```json
{
  "alias": "proof-01",
  "experimentId": "experiment-01",
  "arm": "proof-01",
  "stopPolicy": "first_order",
  "stopAt": "2030-01-01T00:00:00.000Z",
  "buildSha": "REVIEWED_BUILD_SHA",
  "tokenIds": ["YES_TOKEN_ID", "NO_TOKEN_ID"],
  "config": {
    "market": { "kind": "condition", "conditionId": "CONDITION_ID" },
    "maxMarkets": 1,
    "config": {
      "observationSlots": 6, "lookaheadMs": 3600000, "firstEntryWindowMs": 30000,
      "pairSum": 0.96, "levels": 1, "sizeShares": 10, "maxSpreadCents": 10,
      "inventoryCapShares": 10, "marketCapUsd": 60, "realizedLegCap": false,
      "engineVersion": "v1", "cancelP95Ms": 181, "filledLegPauseMs": 30000,
      "requoteTicks": 2, "minHalfSpreadCents": 2, "velocityPauseCents": 3,
      "minFairPrice": 0.2, "maxFairPrice": 0.8, "maxUnhedgedCostUsd": 20,
      "maxHedgePairSum": 1.01
    },
    "risk": { "nightLossStopUsd": 50, "lossBudgetUsd": 100, "maxOpenCostUsd": 120 }
  }
}
```

Generate the pinned input and run the lifecycle:

```sh
node scripts/quant/paper-runner.mjs make-spec "$PRIVATE_ROOT" "$PRIVATE_ROOT/draft.json" > "$PRIVATE_ROOT/pinned.json"
node scripts/quant/paper-runner.mjs enroll "$PRIVATE_ROOT" "$PRIVATE_ROOT/pinned.json"
node scripts/quant/paper-runner.mjs start "$PRIVATE_ROOT" proof-01
node scripts/quant/paper-runner.mjs stop "$PRIVATE_ROOT" proof-01
node scripts/quant/paper-runner.mjs reconcile "$PRIVATE_ROOT" proof-01
node scripts/quant/paper-experiments.mjs list-root "$PRIVATE_ROOT"
```

Enrollment reserves the alias before registration and stores the bearer in a mode-0600 file in its private directory. Never publish this directory. An interrupted or uncertain registration quarantines the alias; do not retry it. Start writes a durable marker before enabling and never resumes an earlier run. On interruption or deadline it submits a disable; reconcile the command and venue receipts, including if the process is killed. `reconcile` reports only control state; it does not verify the venue. Review capacity and remaining orders manually.

For existing accounts, `node scripts/quant/paper-experiments.mjs list <private-inventory.json>` or `status <private-inventory.json> <alias>` reads a JSON array with `alias`, `account` (billing account ID), `keyEnv` (name of the owner's bearer environment variable), `version`, `config` (ledger hashes), `assignmentIds`, and verified account `createdAt`. Alternatively use a private `keyFile` instead of `keyEnv`. Aliases and accounts must be unique. This path is read-only and never enrolls.

P&L is the existing ledger's settled net over the last 24 hours. A fully observed isolated account with no fills or positions and history back to its creation shows zero trading P&L and explicitly says there is no settled sample. Missing, stale, inconsistent or incomplete evidence is unknown. A confirmed stopped observation must match the current revision; other observations must have an unexpired freshness deadline. Simulated economics are not DAO profit.

Applied guides: [Preview paper experiments](https://poly.cognidao.org/knowledge/preview-paper-experiments), [Account controls](https://poly.cognidao.org/knowledge/use-account-controls), [Paper account fidelity](https://poly.cognidao.org/knowledge/paper-account-north-star), and [Algorithm contract](https://poly.cognidao.org/knowledge/poly-algorithm-contract).
