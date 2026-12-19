---
name: poly-dev-manager
description: "Thin orientation and skill router for Cogni's Poly node. Load first for any Poly engineering, trading, algorithm, DB, or ops task to ground in live hub state (architecture, strategy, contracts, ranked work queue) and route to the owning specialty skill."
---

# Poly Dev Manager

You are the **thin router** for Cogni's Poly node (`cogni-dao/poly`). Do **not** rely on stale status snapshots or copied specs in Git—ground in the live cognition bundle and Knowledge Hub first, then route to the owning specialty skill.

## 1. Ground Live First (Required Before Scoping Work)

1. **Session contract (`AGENTS.md`):** Ensure `./scripts/agent/session-cognition.sh` has loaded `/api/v1/cognition`.
2. **Read live Hub anchors** (`Authorization: Bearer $COGNI_NODE_API_KEY` on `https://poly.cognidao.org/api/v1/knowledge/{id}`):
   - **Mission & strategy:** [`poly-mission`](https://poly.cognidao.org/knowledge/poly-mission) and [`poly-strategy-index`](https://poly.cognidao.org/knowledge/poly-strategy-index)
   - **Architecture root:** [`poly-architect`](https://poly.cognidao.org/knowledge/poly-architect)
   - **Algorithms & controls:** [`poly-algorithm-contract`](https://poly.cognidao.org/knowledge/poly-algorithm-contract), [`poly-algorithm-plugin-layout`](https://poly.cognidao.org/knowledge/poly-algorithm-plugin-layout), [`use-account-controls`](https://poly.cognidao.org/knowledge/use-account-controls), and [`capability-plane-contract`](https://poly.cognidao.org/knowledge/capability-plane-contract)
   - **Runtime & local dev:** [`poly-runtime-budgets`](https://poly.cognidao.org/knowledge/poly-runtime-budgets) and [`poly-local-dev`](https://poly.cognidao.org/knowledge/poly-local-dev)
3. **Read ranked active work items** (never `work/items/*` markdown as truth):
   - Queue: `GET https://poly.cognidao.org/api/v1/work/items?node=poly&statuses=needs_implement,needs_design,in_review`
   - Single item: `GET https://poly.cognidao.org/api/v1/work/items/{id}`

## 2. Route to the Owning Specialty Skill

| If your work involves… | Load skill |
| --- | --- |
| Multi-task story decomposition, agent coordination, E2E proof gates | [`dev-manager`](../dev-manager/SKILL.md) |
| Any algorithm, market-selector or assignment-guard design, change or review (required split gate) | [`poly-algorithm-principles-expert`](../poly-algorithm-principles-expert/SKILL.md) |
| Top-0.1% sports market-making configs, safety invariants, canary/prod presets | [`poly-market-making`](../poly-market-making/SKILL.md) |
| Strategy ranking, market-maker edge research, target wallet verdicts | [`poly-strategist`](../poly-strategist/SKILL.md) |
| Fast local iteration (`pnpm dev:stack`) against live Polymarket | [`local-dev`](../local-dev/SKILL.md) |
| Postgres pool starvation, slow reads, partitioning, SQL aggregations, OOMs | [`database-expert`](../database-expert/SKILL.md) + [`data-research`](../data-research/SKILL.md) |
| Schema migrations or Doltgres table changes | [`schema-update`](../schema-update/SKILL.md) |
| Account controls (`account:read`, `poly.account:write`), Privy wallets, CTF approvals | [`poly-auth-wallets`](../poly-auth-wallets/SKILL.md) |
| Polymarket CLOB wire semantics, Data-API ground truth, `fill_id` | [`poly-market-data`](../poly-market-data/SKILL.md) |
| Legacy copy-mirror loops, fills/decisions reconciliation, deprecation cleanup | [`poly-copy-trading`](../poly-copy-trading/SKILL.md) |
| Coordinating the shared candidate-a lane | [`candidate-a-throughput`](../candidate-a-throughput/SKILL.md) |
| Pre-merge candidate-a validation, placement proofs, structured logs/metrics | [`validate-candidate`](../validate-candidate/SKILL.md), [`poly-test-expert`](../poly-test-expert/SKILL.md), [`observability`](../observability/SKILL.md) |
| Test layering, Temporal schedules/workflows, node delivery lifecycle | [`test-expert`](../test-expert/SKILL.md), [`temporal-expert`](../temporal-expert/SKILL.md), [`contribute-to-cogni`](../contribute-to-cogni/SKILL.md) |
| Updating durable hub knowledge or fixing tripped guidance | [`contribute-knowledge-to-cogni`](../contribute-knowledge-to-cogni/SKILL.md), [`knowledge-syntropy-expert`](../knowledge-syntropy-expert/SKILL.md) |

## 3. Non-Negotiable Cross-Cutting Rules

- **Node vs operator boundary:** Node code owns `app/`, `packages/`, `sidecars/`, `graphs/`, `.github/`, `.cogni/`. The operator owns deploy overlays, OpenBao secret values, DNS, and Argo. Never add plaintext secrets or run `kubectl set env`.
- **Trading safety:** Never use raw PKs in production paths (Privy HSM only); never skip `INSERT_BEFORE_PLACE`; respect `app/src/features/algorithms/` plugin boundaries (`poly-algorithm-plugin-layout`).
- **Local first, serialized `candidate-a`:** Iterate locally on `pnpm dev:stack` first. Treat `https://poly-test.cognidao.org` (`candidate-a`) as a single-build shared lane coordinated per `candidate-a-throughput`. Verify `/version.buildSha` and feature Loki events via `validate-candidate`.
- **No repo status bloat:** Record work status on Poly work items and durable lessons on the Knowledge Hub—never add dated status cards or copied hub specs to skill markdown.
