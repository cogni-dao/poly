---
name: local-dev
description: "Run the full Poly node locally (app + LangGraph + Docker Compose infra) and iterate on algorithms against live Polymarket through the real runtime. Use for: 'local dev', 'pnpm dev:stack', 'run poly locally', 'iterate on an algorithm locally', 'local proof'. Not for candidate-a proofs (poly-test-expert, validate-candidate)."
---

# Poly local dev

This file is only a pointer. It holds no procedure or rules; a copy here drifts from the hub.

Read in full before acting (Bearer `COGNI_NODE_API_KEY`; operator rows with the operator key):

| Need | Hub atom |
| --- | --- |
| Who holds the stack, start, sign-in, agent access, stop | `GET https://poly.cognidao.org/api/v1/knowledge/poly-local-dev` |
| First-time setup and failure signatures | `GET https://poly.cognidao.org/api/v1/knowledge/poly-local-bootstrap` |
| Algorithm proof through the native trigger | `GET https://poly.cognidao.org/api/v1/knowledge/poly-local-iteration` |
| Node local stack, bindings, isolation | `GET https://cognidao.org/api/v1/knowledge/local-agent-development` |

Fix the guidance in the hub atoms through a reviewed inbox, never here.
