---
name: local-dev
description: "Run the full Poly node locally (app + LangGraph + native Postgres) and iterate on algorithms against live Polymarket through the real runtime. Use for: 'local dev', 'pnpm dev:stack', 'run poly locally', 'iterate on an algorithm locally', 'local proof'. Not for candidate-a proofs (poly-test-expert, validate-candidate)."
---

# Poly local dev

This file is only the trigger. The hub owns the procedure; read these in full before acting:

- Operator `GET https://cognidao.org/api/v1/knowledge/local-agent-development` — the node local stack (`pnpm dev:stack`, `dev:preflight`, `dev:verify`, `dev:runtime`), bindings and isolation rules.
- Poly `GET https://poly.cognidao.org/api/v1/knowledge/poly-local-bootstrap` — Poly inputs, one capped Postgres, readiness gate, geoblock oracle.
- Poly `GET https://poly.cognidao.org/api/v1/knowledge/poly-local-iteration` — proof standard: the algorithm's native trigger through the real planner, ledger and executor.

Poly deltas to node-template: `scripts/dev/local-stack.mjs` treats Doltgres as optional. Poly's AGENTS.md forbids containers, so use native services (Homebrew `postgres`, `redis-server`, `temporal server start-dev`). Never touch another workspace's database or port. Heavy local commands need the human's grant this session.

## Local trading loop

The hub owns the steps and the failure signatures: `poly-local-bootstrap` (start, grants, wallet, egress) and `deterministic-validation` (the copy loop). Run the repo's tools, never your own launcher, and keep each blocking wait under 6 minutes.

- Owner session: `node scripts/dev/siwe-login.mjs http://127.0.0.1:3200 --slug local-owner --pk $POLY_TEST_TRADER_OWNER_PK` (host must match `NEXTAUTH_URL`).
- Agent control: register at `/api/v1/agent/register`, ask `account:read` and `poly.account:write` at `/api/v1/agent/access-requests`, approve each token as the owner at `POST /api/v1/agent-access/mine`. Caps live in the owner's `PUT /api/v1/poly/wallet/grants`.
- Fund: the human sends POL to `COPY_TEST_WALLET_SIGNER`; `copy-test-wallet.mjs fund`, then `withdraw pUSD <amount> <local funder_address>`.
- Stop the stack by its process group; signalling the `pnpm` wrapper alone leaves `next` running on the port.
