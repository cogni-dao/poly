---
name: poly-market-making
description: "Configure, tune or debug Poly's two-sided sports market maker (`poly.market-maker.two-sided`, production `2aa53f4c` or the candidate-a canary): pair-cost overpay, one-sided inventory, selector gates, markouts, or which maker change to try next. The rules live in the hub atoms this file points to."
---

# poly-market-making

This file is only a pointer. It holds no configs, numbers or rules; a copy here drifts from the hub.

1. Run the session bundle's "Recall before you act" command first.
2. Read and follow these hub atoms (Bearer `COGNI_NODE_API_KEY`, `GET https://poly.cognidao.org/api/v1/knowledge/<id>`):

| Need | Atom |
| --- | --- |
| Which maker change to build, test or ship next | `maker-experiment-board` |
| Phases, exits and kill triggers | `market-making-roadmap` |
| Planner rules and parameter meaning | `market-maker-pricing-engine` |
| Experiment presets, comparison and verdict | `poly-algo-experiments` |
| Algorithm, selector or guard split | `poly-algorithm-principles-expert` |

3. Route each change through [poly-architect](https://poly.cognidao.org/knowledge/poly-architect) §4 or §5 and open the entrypoint it names.

Fix the guidance in the hub atom through a reviewed inbox, never here.
