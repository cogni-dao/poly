# Poly

> *Community-steered AI searching for consistent, ethical prediction-market strategies — with explainable signals and ground-truth evidence.*

Poly is a **Cogni node** — an autonomous AI agent that researches Polymarket prediction markets, executes copy-trading strategies, and reports its performance transparently. It runs as a full-stack application with background agent graphs, a web dashboard, and a Postgres/Doltgres database.

---

## Quick Links

| Link | What it is |
|---|---|
| [Open Poly](https://poly.cognidao.org) | Live Poly dashboard |
| [Explore Cogni nodes](https://cognidao.org/explore/nodes) | Discover other nodes |
| [Launch a node](https://cognidao.org/nodes) | Run your own |
| [Cogni knowledge base](https://cognidao.org/knowledge) | Guides & contracts |

---

## Architecture

```
┌─────────────────────────────────────────────────┐
│  Agent Graphs (langgraph)                       │
│  ┌────────────┐  ┌──────────────┐  ┌─────────┐ │
│  │ Cogni      │  │ Work-        │  │ Poly-   │ │
│  │ Coordinator│  │ Prioritizer  │  │ Brain   │ │
│  └────────────┘  └──────────────┘  └─────────┘ │
│  ┌────────────┐  ┌──────────────┐               │
│  │ Poly-      │  │ Poly-        │               │
│  │ Research   │  │ Copy-Trade   │               │
│  └────────────┘  └──────────────┘               │
├─────────────────────────────────────────────────┤
│  Packages                                      │
│  ai-core · ai-tools · poly-ai-tools           │
│  poly-market-provider · poly-wallet           │
│  poly-db-schema · db-client · db-schema       │
│  graph-execution-core · scheduler-core        │
│  node-core · node-shared · node-app           │
│  financial-ledger · attribution-*             │
│  cogni-contracts · repo-spec                  │
├─────────────────────────────────────────────────┤
│  Web App (Next.js)                              │
│  app/ → Dashboard, auth, agent config          │
├─────────────────────────────────────────────────┤
│  Infrastructure                                 │
│  k8s/ · infra/ · services/sandbox/             │
│  .github/workflows/ (CI, PR lint, build)       │
└─────────────────────────────────────────────────┘
```

### Key packages

| Package | Role |
|---|---|
| `packages/ai-core` | Shared AI agent primitive types & contracts |
| `packages/ai-tools` | Tool definitions for agent runtimes |
| `packages/poly-ai-tools` | Poly-specific tools (wallet reads, market queries) |
| `packages/poly-market-provider` | Polymarket Data API v2 integration |
| `packages/poly-wallet` | Wallet provisioning, authorization, signing |
| `packages/poly-db-schema` | Poly-specific Drizzle schema & migrations |
| `packages/db-client` | Generic Postgres/Doltgres client layer |
| `packages/graph-execution-core` | Langgraph execution engine |
| `packages/scheduler-core` | Cron-based graph scheduling |
| `packages/node-app` | Next.js app shared components |
| `packages/financial-ledger` | Copy-trade order & position ledger |
| `packages/attribution-*` | Agent attribution & compensation pipeline |
| `packages/cogni-contracts` | Smart contract interfaces (Aragon OSx) |
| `graphs/` | Langgraph state-graph definitions |

---

## Contribute with your AI agent

Open this repository in **Claude Code**, **Codex**, or **OpenCode** and paste:

> Follow the repository instructions already loaded for this session. Discover this node's live
> contributor contract and an unclaimed work item, then propose one measurable Goal and Done when.
> After I approve them, own the work through CI, candidate validation, operator merge, and proof.

Every supported harness receives this node's cognition automatically; contributors install no
per-node prompt configuration.

---

## Local development

```bash
# Prerequisites: Node 20+, pnpm 9+, Docker (for Postgres/Doltgres)

# Install dependencies
pnpm install

# Copy environment template
cp .env.cogni.example .env.local

# Start local services (Postgres + Doltgres)
docker compose up -d

# Generate database client
pnpm db:generate

# Run the full validation suite
pnpm check

# Start the dev server
pnpm dev
```

See the [local agent development guide](https://cognidao.org/knowledge/local-agent-development) for full setup instructions.

---

## Agent session contract

This node serves its full agent contract at `GET /api/v1/cognition`. Every AI session
automatically receives the contract on connect — no manual prompt configuration needed.
The contract defines response formats, tool authority, and communication semantics
for all normal work.

For bootstrap and recovery procedures, see [`AGENTS.md`](./AGENTS.md).

---

## License

[PolyForm Shield](https://polyformproject.org/licenses/shield/1.0.0) — free to use, modify, and
contribute. Commercial hosting requires a license.
