// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/work/rank-policy/route`
 * Purpose: Read-only HTTP endpoint returning the active declarative work-item ranking policy metadata.
 * Scope: Auth-protected GET via `getSessionUser`; delegates envelope construction to `handleWorkRankPolicyRequest`
 *   in `@cogni/work-items` and validates output with `WorkItemRankPolicyMetadataSchema`.
 * Invariants:
 *   - AUTH_VIA_GETSESSIONUSER: bearer token or session cookie required (401 when unauthenticated).
 *   - ONE_TERMINAL_LOG: emits `EVENT_NAMES.WORK_RANK_POLICY_GET_SUCCESS` once per request with host-owned
 *     `reqId`, `routeId: ctx.routeId`, and `durationMs` placed after spread package fields.
 *   - READ_ONLY_METADATA: exposes only the compiled policy ID, version, hash, description, requiredAxes, and AST.
 * Side-effects: IO (HTTP response, structured log event)
 * Links: app/src/node-extensions.ts, app/src/bootstrap/container.ts, task.1791071445
 * @public
 */

import {
	handleWorkRankPolicyRequest,
	WorkItemRankPolicyMetadataSchema,
} from "@cogni/work-items";
import { NextResponse } from "next/server";

import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/v1/work/rank-policy — Return metadata for the active work-item ranking policy.
 */
export const GET = wrapRouteHandlerWithLogging(
	{ routeId: "work.rank-policy", auth: { mode: "required", getSessionUser } },
	async (ctx) => {
		const startedAt = performance.now();
		const result = handleWorkRankPolicyRequest(
			getContainer().workItemRankPolicy,
		);
		const body = WorkItemRankPolicyMetadataSchema.parse(result.body);
		const { event: _event, ...fields } = result.event;
		logEvent(ctx.log, EVENT_NAMES.WORK_RANK_POLICY_GET_SUCCESS, {
			...fields,
			reqId: ctx.reqId,
			routeId: ctx.routeId,
			durationMs: performance.now() - startedAt,
		});
		return NextResponse.json(body, { status: result.status });
	},
);
