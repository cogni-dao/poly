---
name: local-dev
description: "Run the full Poly node locally (app + LangGraph + Docker Compose infra) and iterate on algorithms against live Polymarket through the real runtime. Use for: 'local dev', 'pnpm dev:stack', 'run poly locally', 'iterate on an algorithm locally', 'local proof'. Not for candidate-a proofs (poly-test-expert, validate-candidate)."
---

# Poly local dev

This file is only the trigger. The hub owns the procedure; read these in full before acting:

- Operator `GET https://cognidao.org/api/v1/knowledge/local-agent-development` — the node local stack (`pnpm dev:stack`, `dev:preflight`), bindings and isolation rules.
- Poly `GET https://poly.cognidao.org/api/v1/knowledge/poly-local-bootstrap` — Poly inputs, one capped Postgres, readiness gate, geoblock oracle.
- Poly `GET https://poly.cognidao.org/api/v1/knowledge/poly-local-iteration` — proof standard: the algorithm's native trigger through the real planner, ledger and executor.

Local orchestration uses `@cogni-dao/local-dev` (`cogni-local-dev`), which treats `DOLTGRES_URL` as optional. Docker Compose (`LOCAL_DEV_BACKEND=docker`) runs backing infra (`postgres`, `redis`, `temporal`, `litellm`) via `pnpm dev:init` -> `pnpm dev:stack` -> `pnpm dev:verify` -> `pnpm dev:login` -> `pnpm dev:down` (`pnpm dev:status` checks state; pass `--backend native` only in Docker-less sandboxes; `--volumes` wipes DB—omit during handoff). Never touch another workspace's database or port. Heavy local commands need the human's grant this session.

## Local trading loop

Read Poly `GET https://poly.cognidao.org/api/v1/knowledge/poly-local-dev` first. It owns who may run the local stack (only the session the human named top-priority dev), the one-command loop, agent account control through standard grants, money and stop. Setup and failure signatures: `poly-local-bootstrap`.
