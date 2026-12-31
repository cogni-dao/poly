// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/knowledge/contributions/status/route`
 * Purpose: POST batch status and mergeability check for knowledge contribution inboxes.
 * Scope: Auth-protected read-only check over explicit ids/URLs and/or current open inboxes.
 * Invariants: VALIDATE_IO, AUTH_VIA_GETSESSIONUSER, SERIAL_PREVIEW_MERGE.
 * Side-effects: IO (Doltgres reads via container service; sequential previewMerge for open rows only)
 * @public
 */

import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { handleBatchStatus } from "../_handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = wrapRouteHandlerWithLogging(
	{
		routeId: "knowledge.contributions.status",
		auth: { mode: "required", getSessionUser },
	},
	async (ctx, request, sessionUser) =>
		handleBatchStatus(request, sessionUser, ctx.log, ctx.reqId, ctx.routeId),
);
