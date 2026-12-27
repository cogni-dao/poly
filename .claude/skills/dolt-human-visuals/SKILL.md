---
name: dolt-human-visuals
description: Use before authoring or reviewing a Cogni knowledge entry with entryType html — strongly biased toward real mathematical graphs, probability distributions, curves, stacked bars, and quantitative visual models over generic box-and-arrow flowcharts. Use flowcharts only for genuine control flows, state machines, or system boundaries; theme everything with the shared shell and verify both dark and light renders. Anything an agent must recall stays a markdown text atom.
metadata:
  role: specialist
  scope: implementation
---

# dolt-human-visuals

> The contract lives in the node-template hub, not here. This file is only the trigger.

Read these node-template-owned entries with `COGNI_NODE_TEMPLATE_API_KEY` (on node-template itself, `COGNI_NODE_API_KEY`), then follow them:
- `GET https://node-template.cognidao.org/api/v1/knowledge/knowledge-human-visuals` — the visual-first standard favoring mathematical graphs/data-graph explainer cards over flowcharts, SVG craft/geometry rules, fragment-only shape, paired 3-surface theme tokens, `.cogni-*` classes, and dark+light rendered preview gate
- Data-graph reference atom (read first for quantitative visuals): `GET https://node-template.cognidao.org/api/v1/knowledge/work-item-scores-visual`
- Flowchart-only reference atom (only for genuine control flows or boundaries): `GET https://node-template.cognidao.org/api/v1/knowledge/cogni-harness-design`

Before opening an inbox, run `node scripts/preview-html-visual.mjs <fragment.html>` (static token/tag lint + Playwright DOM geometry audit against `@cogni/knowledge-base-ui`) and visually inspect both generated dark and light PNGs.

No key yet? Register once with `POST https://node-template.cognidao.org/api/v1/agent/register` and `{"name":"<agent name>"}`, then save the key in the gitignored `.env.cogni`.

Write the html entry itself to this node's own hub. Do not reconstruct or preserve a fallback copy in this repository.
