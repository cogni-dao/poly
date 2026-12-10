---
name: poly-test-expert
description: "Prove a Poly trading change live on candidate-a in minutes with copy_test_wallet, the agent-run Polymarket wallet the candidate flagship copies. Use for: 'test this placement change', 'make the target trade', 'copy_test_wallet', 'fund the test wallet', 'deterministic e2e', 'why did the flagship not copy the test trade', validate-candidate §4c, story.5037. Not for paper A/B (tenant-matrix-evaluator) or unit-test layering (test-expert)."
---

# Poly test expert

You make a real target trade happen on demand, then check that the candidate-a flagship copied it with the build under test.

Read first, in this order (poly hub `GET /api/v1/knowledge/{id}`):
1. `deterministic-validation`: the goal, the loop and the pass rules.
2. `copy-test-wallet`: the wallet, why its orders come from candidate-a, caps, funding.
3. `copy-setup-write-capability`: how an agent sets the flagship's target with `poly.account:write`.
4. `validate-candidate` §4c: where the loop's result goes in the scorecard.

## The wallet

| | |
|---|---|
| Privy app | local `.env.local` `PRIVY_USER_WALLETS_*` (not candidate-a's tenant app) |
| Privy wallet id | `glj065e72k5qeztdp3y4y9vh` |
| Signer EOA | `0x2cF75a930C97Bd3641A9b211421BDc4341609a88` |
| Deposit Wallet (copy target, holds pUSD) | `0x568ecd6140196b4711f7184dcb26133c428f7e8a` |

## Commands (repo root)

```bash
set -a; source .env.local; set +a          # Privy app + POLYGON_RPC_URL
node app/scripts/copy-test-wallet.mjs status        # balances, positions, last trades
node app/scripts/copy-test-wallet.mjs setup         # idempotent gasless approvals
node app/scripts/copy-test-wallet.mjs fund-address  # bridge address: Polygon USDC/POL lands as pUSD
node app/scripts/copy-test-wallet.mjs busy-target   # no-spend default: wallets trading every minute
node app/scripts/copy-test-wallet.mjs pick          # fee-free market with a real ask
COGNI_NODE_API_KEY_CANDIDATE=... node app/scripts/copy-test-wallet.mjs buy <token> 1
```

**Geoblock gate.** The Polymarket CLOB answers 403 to orders from the agent's machine (US, close-only). `buy`/`sell` call `POST https://poly-test.cognidao.org/api/v1/poly/copy-test-wallet/orders`, which posts from candidate-a's egress. That is the user-boundary case in hub atom `polymarket-two-geo-boundaries`. Use `buy`/`sell` only after the CEO accepts that risk in writing on story.5037. Until then, use `busy-target`. Never post from your machine and never use a proxy.

## The loop (one run, 1–5 minutes)

1. Choose the target: `busy-target` (default), or copy_test_wallet if the geoblock gate is accepted and `status` shows pUSD ≥ $2.
2. Set the flagship target: `POST /api/v1/poly/account/copy-setup` on candidate-a, `target_wallet` = the chosen wallet, `sizing_policy_kind: min_bet`, `lease_seconds: 1800`.
3. Busy target: wait for its next trade. copy_test_wallet: `pick`, then `buy <token> 1`.
4. Within 300 s: the flagship decision for the target is `placed` (`recent-attempts`), and Loki has `poly.clob.place` phase ok for it.
5. Disable the target (and `sell` any test position). Record the run on the work item.

A skip, an error or a missing row fails the run. Never cite a run you did not read back.
