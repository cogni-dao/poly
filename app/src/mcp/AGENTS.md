# mcp · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @derek @core-dev
- **Status:** active

## Purpose

Poly's thin binding for `@cogni-dao/node-mcp` (stateless Streamable HTTP MCP endpoint at `/api/v1/mcp` and browser WebMCP provider via `@cogni-dao/node-mcp/webmcp`).

## Pointers

- [Root AGENTS.md](../../../AGENTS.md)
- [poly-mcp-adoption](https://poly.cognidao.org/knowledge/poly-mcp-adoption)
- [node-mcp-design](https://node-template.cognidao.org/knowledge/node-mcp-design)

## Boundaries

```json
{
  "layer": "mcp",
  "may_import": ["mcp", "features", "ports", "contracts", "bootstrap", "shared"],
  "must_not_import": ["app", "core"]
}
```

## Public Surface

- **Exports:** `createNodeMcpServer`, `NodeMcpPorts` from `server.ts`
- **Route:** `POST /api/v1/mcp` (`app/src/app/api/v1/mcp/route.ts`, ports in `_ports.ts`)
- **Browser subpath:** `<NodeWebMcpProvider />` mounted in `app/src/app/providers.client.tsx`
- **Env/Config keys:** `APP_BASE_URL` (optional allowed origin for `ORIGIN_CHECK`), `APP_BUILD_SHA`
- **Files considered API:** `server.ts`

## Responsibilities

- This directory **does**: bind `@cogni-dao/node-mcp` to `agentAuthority.authorizeRoute`, `routeAttribution`, structured logger, `APP_BASE_URL`, and Poly's read-only capability-plane `extraTools`.
- This directory **does not**: implement domain rules, duplicate capability-plane authorization, persist state, or expose banned shell/repo/vcs/web-search/schedule/credit/knowledge-write tools.

## Standards

- Core write tools (`work_item_create`, `work_item_update`, `work_item_artifact_record`, `knowledge_contribution_create`) call `authorizeRoute` per call with `routeAttribution(caller.userId)`.
- Poly `extraTools` (`poly_portfolio_snapshot`, `poly_algorithms`, `poly_maker_status`, `poly_research_runs_list`, `poly_research_run_read`, and temporary `knowledge_contribution_status` until promoted to core `@cogni-dao/node-mcp`) are read-only and delegate to existing route handlers.
- `app/src/mcp/server.ts` stays server-only; browser code imports `@cogni-dao/node-mcp/webmcp` only.
