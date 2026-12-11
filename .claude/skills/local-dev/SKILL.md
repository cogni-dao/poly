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

## Local trading loop (proven steps, 2026-12-11)

Run the repo's tools; never write your own launcher. Keep every blocking wait under 6 minutes.

1. Services: one capped native Postgres (`pg_ctl -D ~/.local/share/cogni-poly-<workspace>/pg start`, 32 connections), `redis-server`, `temporal server start-dev --db-filename …/temporal.db --namespace cogni-local`. Then `pnpm dev:stack`. Never open `/` in dev: its `async_hooks` compile error turns every route into a 500 until restart.
2. Local DB grant: migrations grant `agent_has_scope` and `agent_roles` to `CURRENT_USER`; locally that is `migration_poly`, so grant both to `app_poly, service_poly` once, or wallet connect fails with `permission denied for function agent_has_scope`.
3. Owner: `node scripts/dev/siwe-login.mjs http://127.0.0.1:3200 --slug local-owner --pk $POLY_TEST_TRADER_OWNER_PK` (key kept in `.env.local`; use `127.0.0.1`, matching `NEXTAUTH_URL`).
4. Wallet: `POST /api/v1/poly/wallet/connect` with consent and `defaultGrant`, then `POST /api/v1/poly/wallet/enable-trading` (gasless). Fund the returned `funder_address` with pUSD; the human sends money.
5. Agent: `POST /api/v1/agent/register`, ask `account:read` and `poly.account:write` at `/api/v1/agent/access-requests`; the owner session approves each token at `POST /api/v1/agent-access/mine` with `Origin: http://127.0.0.1:3200`.
6. Egress: `https://polymarket.com/api/geoblock` must say `blocked:false` before any order.
7. Copy loop: the poly-test-expert loop (busy-target, `set` `min_bet`, read `poly.clob.place`, always `disable`) against `http://127.0.0.1:3200` with the local agent key.
