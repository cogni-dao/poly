---
name: poly-test-expert
description: "Prove a Poly live-venue wire change on candidate-a in minutes (maker and algorithm logic prove on a candidate-a paper account instead, per validate-candidate §4c): run a minimum-size maker assignment on the candidate flagship with poly.account:write, then read its order. Use for: 'test this live-venue wire change', 'deterministic e2e', 'why did the flagship not place', story.5037. Not for paper A/B (tenant-matrix-evaluator) or unit-test layering (test-expert)."
---

# Poly test expert

Read first (poly hub `GET /api/v1/knowledge/{id}`): `deterministic-validation` (goal, loop, pass rules), `validate-candidate-live-money` (the candidate flagship and its live-money steps), `use-account-controls` (account writes, timing a write), `validate-candidate` §4c (it sends maker and algorithm logic to a candidate-a paper account, not here).

Poly runs no copy-trading. The live-venue proof is a minimum-size maker assignment on the candidate flagship. Nobody places an order to create a market event.

## Your config lives in your .env.cogni

The hub and repo are public. Keys stay in your gitignored `.env.cogni`:

| var | value |
| --- | --- |
| `COGNI_NODE_API_KEY_CANDIDATE` | your candidate-a agent key; it needs `account:read` and `poly.account:write` on the flagship |

The CEO approves `poly.account:write` and `account:read` for you on `/profile` and turns them Off when done.

## The loop (one run, about 10 minutes, candidate-a)

Find the flagship account: `GET https://poly-test.cognidao.org/api/v1/agent/access-requests` with your candidate key. The row with `scope: "poly.account:write"`, `state: "granted"` names its `accountId`.

1. Sweep: `GET /api/v1/poly/account/algorithms`. Record the saved config and `desiredEnabled`. If the assignment is enabled, `disable` it first. A write to an enabled assignment needs `disable`, `configure`, `enable`.
2. `configure` `poly.market-maker.two-sided` with `maxMarkets` 1 and the smallest `sizeShares` the venue accepts.
3. `enable`. Wait for `observation` `ENABLED` on the serving build and a `quoting` slate item. An empty `observation.slate` is `unavailable`, never a pass.
4. Read `recent-attempts` and Loki `poly.clob.place`. The order must be placed, `phase:"ok"`, and carry the property under test. Confirm it on the CLOB or data-api. Never confirm a maker fill on `/v2/trades`.
5. `disable`. Require `STOPPED` at the current revision and zero open orders, then restore the recorded config. Read back that the `poly_algorithm_commands` audit rows match the writes. Record the run and the enable-to-`poly.clob.place` lead time on the work item.

A skip, an error or a missing row fails the run.

## Local loop

The same loop runs against the local app with a local owner wallet: hub atom `poly-local-dev`. Local orders go out only when `https://polymarket.com/api/geoblock` reports `blocked:false` for the machine's egress.
