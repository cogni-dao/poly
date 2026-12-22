---
name: knowledge-syntropy-expert
description: Poly's agent-syntropy lane. Use to plan, curate, refine or debug Poly's hub, agent cognition and knowledge flow: what deserves an atom, which domain owns it, refine or extend, and the lane's meta bets.
---

# knowledge-syntropy-expert

This file is only a pointer. Poly's agent-syntropy lane lives in the Poly hub's `meta` domain; read with `COGNI_NODE_API_KEY`.

1. Build on the last agent: resolve the lane's due `meta` bets and read its last outcomes, per `GET https://poly.cognidao.org/api/v1/knowledge/poly-edo-loop`. Every change you make carries one `meta` bet.
2. Follow the lane's entry atom `GET https://poly.cognidao.org/api/v1/knowledge/poly-cognition-expert`. It owns how Poly changes and measures `poly-agent-orientation`.
3. Route knowledge to Poly's shelves with `GET https://poly.cognidao.org/api/v1/knowledge/cogni-domain-taxonomy`.
4. For the shared curation method, read the node-template expert `GET https://node-template.cognidao.org/api/v1/knowledge/knowledge-syntropy-expert` with `COGNI_NODE_TEMPLATE_API_KEY`, and load only the rows it routes you to.

Fix Poly's lane through a reviewed inbox on the Poly hub, and the shared method through one on node-template, never here.
