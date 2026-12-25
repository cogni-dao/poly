// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/agent-authority`
 * Purpose: This node's authority object: `createAgentToolAuthority` from `@cogni/agent-grants/host` (the guard store, decision log, admin check,
 *   and the role, ask and mine calls) over this node's tool contracts and its one composed graph catalog (`POLY_NODE_LANGGRAPH_CATALOG`).
 * Scope: Composition only. Takes the service-role (BYPASSRLS) postgres.js client from the container: `agent_roles` and `agent_principals` are
 *   deny-all for the app role. Decides nothing itself (ONE_AUTHORIZE_FN lives in the package). No org, service-auth or payer methods: those
 *   join the package after task.0181's release.
 * Invariants:
 *   - ADMIN_FROM_USER_BINDINGS, DECLARED_SCOPES_FROM_CONTRACTS, NO_SECRETS_IN_LOGS: owned by the package host; see `@cogni/agent-grants/host`.
 *   - ONE_GRANT_PLANE: Poly's own account-grant plane is gone (migration 0093). Its `account:read` grant is an `agent_roles` row, declared once through
 *     `app/src/node-extensions.ts` (the node composition root) and passed here as `routes`.
 * Side-effects: IO (service-role database reads and writes)
 * Links: https://cognidao.org/knowledge/node-capability-grants-standard
 * @internal
 */

import {
  type AgentAuthoritySql,
  type AgentToolAuthority,
  createAgentToolAuthority as createHostAuthority,
} from "@cogni/agent-grants/host";
import type { CatalogBoundTool } from "@cogni/ai-tools";
import type { NodeAdminAuthority } from "@cogni/knowledge-store";
import { COGNI_SYSTEM_PRINCIPAL_USER_ID } from "@cogni/node-shared";
import {
	accountCreditsReadContract,
	workItemArtifactRecordContract,
	workItemUpdateContract,
} from "@cogni-dao/ai-tools";
import type { Logger } from "pino";

import { nodeExtensions } from "@/node-extensions";
import { failureFields } from "@/shared/observability";

import { POLY_NODE_LANGGRAPH_CATALOG } from "./ai/node-catalog";

export type { AgentAuthoritySql, AgentToolAuthority };

/**
 * The `account:read` switch for `node-ai` on /profile. The KPI `poly.market-delta@2` reads the owner's saved rows as `node-ai`, so the
 * owner needs a row to turn On. The package lists a profile row for an AI from its graphs' tool ids (`listMine` -> `scopesByPrincipalOf`),
 * and it learns a tool's scope only from the `tools` it is given. The shared catalog's `node-ai` graph already lists
 * `core__account_credits_read`, but Poly binds no such tool, so its scope was unknown and the row never showed. This record tells the
 * package the scope of that id. It binds nothing and adds no tool to a run. Id and `requires` are the shared contract's own (declared once).
 */
const ACCOUNT_READ_TOOL_RECORD = {
	id: accountCreditsReadContract.name,
	requires: accountCreditsReadContract.requires,
} as const;

/**
 * task.1791071320: scope records for the MCP write tools (`@cogni-dao/node-mcp`). Poly's LangGraph catalog does not bind these tools,
 * so `authorizeRoute` only learns their `work_item:transition` requirement from these shared contracts (declared once, zero bound runtimes).
 */
const MCP_WORK_ITEM_TOOL_RECORDS = [
	{
		id: workItemUpdateContract.name,
		requires: workItemUpdateContract.requires,
	},
	{
		id: workItemArtifactRecordContract.name,
		requires: workItemArtifactRecordContract.requires,
	},
] as const;

/** The `tools` the authority derives its permission tables from: the bound bundle plus the scope records above. */
export function authorityToolRecords(toolBundle: readonly CatalogBoundTool[]) {
	return [
		...toolBundle.map((tool) => ({
			id: tool.contract.name,
			requires: tool.contract.requires,
		})),
		ACCOUNT_READ_TOOL_RECORD,
		...MCP_WORK_ITEM_TOOL_RECORDS,
	];
}

export function createAgentToolAuthority(deps: {
  sql: AgentAuthoritySql;
  nodeAdmin: NodeAdminAuthority;
  log: Logger;
  toolBundle: readonly CatalogBoundTool[];
  /** Create the person's billing account when they turn an account row On and have none yet. */
  ensureBillingAccount: (userId: string) => Promise<string>;
}): AgentToolAuthority {
  return createHostAuthority({
    sql: deps.sql,
    nodeAdmin: deps.nodeAdmin,
    log: deps.log,
    tools: authorityToolRecords(deps.toolBundle),
    ...(nodeExtensions.routes ? { routes: nodeExtensions.routes } : {}),
    graphs: Object.values(POLY_NODE_LANGGRAPH_CATALOG),
    systemUserIds: [COGNI_SYSTEM_PRINCIPAL_USER_ID],
    ensureBillingAccount: deps.ensureBillingAccount,
    failureFields,
  });
}
