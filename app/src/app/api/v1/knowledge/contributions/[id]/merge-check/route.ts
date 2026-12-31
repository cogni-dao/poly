// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/contributions/[id]/merge-check/route`
 * Purpose: POST to preview whether an open contribution merges cleanly into main.
 * Scope: Auth-protected read-only check. Never mutates main or the branch.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER.
 * Side-effects: IO (Doltgres read via admitted native session in container service)
 * @public
 */

import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { handleMergeCheck } from "../../_handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging<{
	params: Promise<{ id: string }>;
}>(
	{
		routeId: "knowledge.contributions.merge_check",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, _request, sessionUser, context) => {
		if (!context) throw new Error("context required for dynamic routes");
		const { id } = await context.params;
		return handleMergeCheck(id, sessionUser, ctx.log, ctx.reqId, ctx.routeId);
	},
);
