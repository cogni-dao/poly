---
name: poly-test-expert
description: "Prove a Poly live-venue wire change on candidate-a in minutes (maker, mirror and algorithm changes prove on a candidate-a paper account instead, per validate-candidate §4c): give the candidate flagship a copy target on a busy public wallet with poly.account:write, then read its copy. Also sets up and manages your own copy_test_wallet. Use for: 'test this live-venue wire change', 'deterministic e2e', 'why did the flagship not copy', story.5037, 'copy_test_wallet', 'withdraw the test wallet'. Not for paper A/B (tenant-matrix-evaluator) or unit-test layering (test-expert)."
---

# Poly test expert

Read first (poly hub `GET /api/v1/knowledge/{id}`): `deterministic-validation` (goal, loop, pass rules), `copy-setup-write-capability` (the agent write grant), `validate-candidate` §4c (it sends maker, mirror and algorithm changes to a candidate-a paper account, not here), `copy-test-wallet` (why it never places orders). Setting up a wallet: follow hub atom `poly-test-wallet-bootstrap`.

## Your config lives in your .env.cogni

The hub and repo are public. Wallet ids, addresses and keys stay in your gitignored `.env.cogni`. Each developer has their own. Names (see `.env.cogni.example`):

| var | value |
| --- | --- |
| `COPY_TEST_WALLET_PRIVY_APP_ID`, `COPY_TEST_WALLET_PRIVY_APP_SECRET` | your local Privy app (falls back to `PRIVY_USER_WALLETS_*` in `.env.local`) |
| `COPY_TEST_WALLET_PRIVY_WALLET_ID`, `COPY_TEST_WALLET_SIGNER`, `COPY_TEST_WALLET_DEPOSIT` | printed by `init` |
| `COGNI_NODE_API_KEY_CANDIDATE` | your candidate-a agent key; it needs `account:read` and `poly.account:write` on the flagship |

## Commands (repo root)

```bash
node app/scripts/copy-test-wallet.mjs busy-target                  # fee-free wallets trading every few minutes
node app/scripts/copy-test-wallet.mjs init                         # once: create your wallet, print env lines
node app/scripts/copy-test-wallet.mjs fund                         # forward the human's POL as pUSD
node app/scripts/copy-test-wallet.mjs status                       # balances, positions, trades
node app/scripts/copy-test-wallet.mjs withdraw pUSD <amount> <to>  # gasless; USDC.e and USDC too
```

The human sends POL to `COPY_TEST_WALLET_SIGNER` only, never to the Deposit Wallet: native POL in a Deposit Wallet cannot be moved by its owner (bug.5121).

## The loop (one run, 1–5 minutes, candidate-a)

Find the flagship account: `GET https://poly-test.cognidao.org/api/v1/agent/access-requests` with your candidate key. The row with `scope: "poly.account:write"`, `state: "granted"` names its `accountId`. Every copy-setup call carries it as `billing_account_id`.

1. Sweep: `GET /api/v1/poly/account/copy-setup?billing_account_id=<id>` lists targets. Disable only test targets an earlier run of this loop created (record each `target_wallet` you set on the work item): `POST /api/v1/poly/account/copy-setup` with `billing_account_id`, `target_wallet`, `action: "disable"`. Never disable a target you did not create. If `set` returns 409 `revision_required`, the owner already copies that wallet: pick the next `busy-target` wallet.
2. `busy-target` (if it exits 1 with `[]`, markets are quiet: retry in 10 minutes). Record the chosen `target_wallet` on the work item first, then `POST /api/v1/poly/account/copy-setup` with `billing_account_id`, `target_wallet` = the top wallet, `action: "set"`, `sizing_policy_kind: "min_bet"`.
3. Wait for Loki `poly.mirror.poll.target_started` (at most 90 s), then the target's next trade.
4. Within 300 s of that trade: the decision is `placed`, `poly.clob.place` has `phase:"ok"` and the property under test, and the CLOB or data-api shows the order.
5. Always disable the target when the run ends: after the first `placed` decision, or on any skip, error or timeout. A live target keeps copying with real money until you disable it. Read back: the test target is off, the owner's targets are unchanged, audit rows match. Record the run on the work item.

A skip, an error or a missing row fails the run. Never place an order for copy_test_wallet.

## Local loop

The same loop runs against the local app with a local owner wallet: hub atom `poly-local-dev`. Local orders go out only when `https://polymarket.com/api/geoblock` reports `blocked:false` for the machine's egress. The owner chose that egress (2026-12-11).
