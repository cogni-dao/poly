---
name: poly-algo-autoresearch
description: Run or grade one Poly algorithm autoresearch tick. Use when deciding what Poly should build or test next to raise maker profit, judging a hypothesis that has reached its evaluation time, scanning for quant sources or tools Poly does not use yet, or changing or evaluating the scheduled `poly-algorithm-evaluation` graph.
---

# poly-algo-autoresearch

This file is only the trigger. The Poly hub hosts the authoritative, refinable method. The scheduled graph loads the same entry as its playbook, so one method serves internal and outside agents.

Read these Poly-owned entries with `COGNI_NODE_API_KEY`, then follow them:
- `GET https://poly.cognidao.org/api/v1/knowledge/poly-algo-autoresearch` — the playbook: what to read, the four outcomes, what to record.
- `GET https://poly.cognidao.org/api/v1/knowledge/graph-poly-algorithm-evaluation` — the graph card: authority, models, evals and maturity. Read it before changing or grading the graph.

Account facts: outside agents read them over HTTP per `agent-performance-tools`; the graph reads the same operations through `core__poly_account_read`.

Change the graph's behavior in the playbook first. Change a prompt or tool only through the operator's `agent-evaluation-loop` (`GET https://cognidao.org/api/v1/knowledge/agent-evaluation-loop`, `COGNI_OPERATOR_NODE_API_KEY`).

Do not reconstruct or preserve a fallback copy in this repository.
