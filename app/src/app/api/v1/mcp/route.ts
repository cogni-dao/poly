// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/mcp/route`
 * Purpose: POST /api/v1/mcp — Poly's stateless Streamable HTTP MCP endpoint (`@cogni-dao/node-mcp`): core read/write tools plus 6 read-only extraTools (3 capability-plane reads, 2 hosted research run reads, + `knowledge_contribution_status`).
 * Scope: Auth and transport hand-off. A signed-in human or a registered bearer agent; anything else is 401 before MCP runs.
 * Invariants:
 *   - STATELESS_CONTAINERS: no session id, JSON responses.
 *   - VIA_FROM_VERIFIED_TOKEN: `via` comes from `resolveRequestActorKind(sessionUser.id)`, never from raw headers.
 *   - SAME_AUTHORITY_PLANE: core write tools run `agentAuthority.authorizeRoute`; Poly extraTools delegate straight to capability-plane GET handlers (`account:read`, non-disclosing 404).
 *   - NO_SECRETS_IN_LOGS: `mcp.request` and `mcp.tool_call` carry ids, names, outcomes and durations only.
 * Side-effects: IO (HTTP response; reads and writes through existing routes and handlers)
 * Links: https://poly.cognidao.org/knowledge/poly-mcp-adoption, https://node-template.cognidao.org/knowledge/node-mcp-design
 * @public
 */

import { NextResponse } from "next/server";
import { resolveRequestActorKind } from "@/app/_lib/auth/request-identity";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { createNodeMcpServer } from "@/mcp/server";
import { handleBatchStatus } from "../knowledge/contributions/_handlers";
import { nodeMcpPorts, polyMcpExtraTools } from "./_ports";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "mcp",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) => {
		const via =
			(await resolveRequestActorKind(sessionUser.id)) === "agent"
				? "bearer"
				: "session";
		const handle = createNodeMcpServer(
			nodeMcpPorts(sessionUser, ctx),
			ctx.log,
			polyMcpExtraTools({
				contributionsStatus: (innerRequest) =>
					handleBatchStatus(
						innerRequest,
						sessionUser,
						ctx.log,
						ctx.reqId,
						"knowledge.contributions.status",
					),
			}),
		);
		const response = await handle(request, {
			caller: {
				userId: sessionUser.id,
				via,
			},
			reqId: ctx.reqId,
		});
		return new NextResponse(response.body, {
			status: response.status,
			headers: response.headers,
		});
	},
);
