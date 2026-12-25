// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@mcp/server`
 * Purpose: Bind `@cogni-dao/node-mcp` to Poly: the agent-grants door, direct-caller attribution, the request logger, the public origin, and read-only Poly extraTools.
 * Scope: Node binding only. Core read/write ports and Poly capability-plane extraTools live in `/api/v1/mcp/_ports.ts`.
 * Invariants:
 *   - SAME_AUTHORITY_PLANE: `authorizeRoute` is the container's `agentAuthority.authorizeRoute`.
 *   - DIRECT_CALLER_ATTRIBUTION: `routeAttribution` from `@cogni/work-items`; no requester, no run id.
 *   - ORIGIN_CHECK: `APP_BASE_URL` is the one origin accepted besides the request URL's own.
 * Side-effects: none at import; the returned handler does IO through the container and the ports.
 * Links: https://poly.cognidao.org/knowledge/poly-mcp-adoption, https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { routeAttribution, type WriteAttribution } from "@cogni/work-items";
import {
	createNodeMcpHandler,
	type NodeMcpDeps,
	type NodeMcpExtraTool,
	type NodeMcpRequestContext,
} from "@cogni-dao/node-mcp";
import { getContainer } from "@/bootstrap/container";
import { getNodeName } from "@/shared/config";
import { serverEnv } from "@/shared/env";
import type { RequestContext } from "@/shared/observability";

export type NodeMcpPorts = Pick<
	NodeMcpDeps<WriteAttribution>,
	"reads" | "writes"
>;

/** One MCP request's handler over Poly's ports and read-only extraTools. Built per request so ports close over the resolved caller. */
export function createNodeMcpServer(
	ports: NodeMcpPorts,
	log: RequestContext["log"],
	extraTools?: readonly NodeMcpExtraTool[],
): (request: Request, context: NodeMcpRequestContext) => Promise<Response> {
	const env = serverEnv();
	return createNodeMcpHandler<WriteAttribution>({
		serverInfo: {
			name: `${getNodeName()}-mcp`,
			version: env.APP_BUILD_SHA ?? "dev",
		},
		...ports,
		...(extraTools ? { extraTools } : {}),
		authorizeRoute: (input) =>
			getContainer().agentAuthority.authorizeRoute(input),
		routeAttribution,
		log,
		allowedOrigins: env.APP_BASE_URL ? [env.APP_BASE_URL] : [],
	});
}
