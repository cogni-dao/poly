---
name: swarm-meta-analysis
description: Run Poly's daily or on-demand outer-loop meta-analysis of the dev-manager and worker swarm across KPIs, scripts/quant/ entropy, Conductor workspaces, cognition DRY rot, due meta bets, and separated Pareto fix dispatch. Use when auditing swarm syntropy vs entropy, reviewing recent PR bloat or dev-manager effectiveness, or running the daily outer-loop audit.
---

# swarm-meta-analysis

This file is only the trigger. The authoritative, refinable method lives on the `node-template` and `poly` hubs.

1. Read the canonical generic method on `node-template.cognidao.org` (with `COGNI_NODE_TEMPLATE_API_KEY`):
   - `GET https://node-template.cognidao.org/api/v1/knowledge/swarm-meta-analysis`
2. Read Poly's DRY overlay and EDO loop rules on `poly.cognidao.org` (with `COGNI_NODE_API_KEY`):
   - `GET https://poly.cognidao.org/api/v1/knowledge/poly-swarm-meta-analysis`
   - `GET https://poly.cognidao.org/api/v1/knowledge/poly-edo-loop`
3. Resolve due `meta` bets first, and file one falsifiable bet per remediation cycle.

Fix Poly's overlay through a reviewed inbox on the Poly hub, and the shared method through one on node-template, never here. Do not reconstruct or preserve a fallback copy in this repository.
