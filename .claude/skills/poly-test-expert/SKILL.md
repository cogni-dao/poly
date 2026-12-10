---
name: poly-test-expert
description: "Prove a Poly placement change live on candidate-a in minutes: give the candidate flagship a leased copy target on a busy public wallet, then read its copy. Use for: 'test this placement change', 'deterministic e2e', 'why did the flagship not copy', validate-candidate §4c, story.5037, copy_test_wallet balances or withdraw. Not for paper A/B (tenant-matrix-evaluator) or unit-test layering (test-expert)."
---

# Poly test expert

Read first (poly hub `GET /api/v1/knowledge/{id}`): `deterministic-validation` (goal, loop, pass rules), `copy-setup-write-capability` (the leased target write), `validate-candidate` §4c, and `copy-test-wallet` (why the test wallet does not trade).

## Commands (repo root)

```bash
set -a; source .env.local; set +a
node app/scripts/copy-test-wallet.mjs busy-target                 # fee-free wallets trading every few minutes
node app/scripts/copy-test-wallet.mjs status                      # copy_test_wallet balances
node app/scripts/copy-test-wallet.mjs withdraw pUSD <amount> <to>  # gasless transfer out
```

## The loop (one run, 1–5 minutes)

1. Sweep: disable any agent target past its lease (`POST /api/v1/poly/account/copy-setup`, action `disable`).
2. `busy-target`, then set the flagship target: `target_wallet` = the top wallet, `sizing_policy_kind: min_bet`, `lease_seconds: 1800`.
3. Wait for Loki `poly.mirror.poll.target_started` (at most 90 s), then the target's next trade.
4. Within 300 s of that trade: the decision is `placed`, `poly.clob.place` has `phase:"ok"` and the property under test, and the CLOB or data-api shows the order.
5. Disable the target after the first `placed` decision. Read back: no agent target active, human targets unchanged, audit rows match. Record the run on the work item.

A skip, an error or a missing row fails the run. Never place an order for copy_test_wallet, and never route Polymarket traffic through a VPN or proxy.
