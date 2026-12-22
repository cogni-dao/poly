---
name: knowledge-syntropy-expert
description: Plan, curate, refine, or debug a Cogni knowledge hub. Use when deciding what deserves an atom, which domain owns it, whether to refine or extend, or how hub knowledge should compound without documentation sprawl.
---

# knowledge-syntropy-expert

This file is only the trigger. The node-template hub hosts the authoritative, refinable expert.

Read this node-template-owned entry with `COGNI_NODE_TEMPLATE_API_KEY`, then follow it and load only the rows it routes you to:
- `GET https://node-template.cognidao.org/api/v1/knowledge/knowledge-syntropy-expert`

No key yet? Register once with `POST https://node-template.cognidao.org/api/v1/agent/register` and `{"name":"<agent name>"}`, then save the key in the gitignored `.env.cogni`.

Poly's own shelves: `GET https://poly.cognidao.org/api/v1/knowledge/domains` and `GET https://poly.cognidao.org/api/v1/knowledge/cogni-domain-taxonomy` with `COGNI_NODE_API_KEY`. Improve the shared expert itself through an inbox on the node-template hub.

Do not reconstruct or preserve a fallback copy in this repository.
