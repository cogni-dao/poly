// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/access-requests`
 * Purpose: AI plane (bearer only). An agent asks for a permission for itself (POST) and lists its own asks per account (GET). This is the external grant path:
 *   the ask is an OFF row; the approver's click (the account owner on `/profile` for `account:read`, a node admin in Admin for a node permission) turns it on.
 * Scope: HTTP validation, the bearer-only plane rule, and delegation to the agent authority (`@cogni/agent-grants/http`). No authority logic.
 * Invariants:
 *   - ASK_RETURNS_ONE_LINK: a waiting ask returns `approvalUrl`: a one-time link (24 hours, a new token on every ask) to `/profile` for an account permission
 *     or `/admin/ai-access` for a node permission, picked by the permission's declared kind. The origin comes from deployment config only (`resolveAgentApprovalOrigin`).
 *   - KIND_PICKS_THE_PLANE: a browser session (or any identity that is not a verified bearer) gets 404, never a result.
 *   - SELF_REQUEST_ONLY: the caller's own user id is the principal and the requester. The body never names another agent.
 *   - NO_SELF_APPROVAL: the ask writes a row with no approver; it opens no lock.
 *   - NODE_DECLARED_SCOPES: an undeclared scope is 400 `invalid_scope`; a scope no route an outside agent can call uses is 400 `no_external_door`.
 *   - The ask door is open by design: any authenticated bearer may ask with no prior grant.
 * Side-effects: IO (service-role database write and read)
 * Links: https://node-template.cognidao.org/knowledge/grant-account-outside-ai
 * @public
 */

import {
  accessRequestCreateHttp,
  accessRequestListHttp,
} from "@cogni/agent-grants/http";

import { httpDeps, readJsonBody, send } from "@/app/_lib/agent-access/respond";
import { getSessionUser } from "@/app/_lib/auth/session";
import { resolveAgentApprovalOrigin } from "@/app/_lib/approval-origin";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Poly's resolver reads the Authorization header first, so a bearer header marks the bearer plane. */
const viaOf = (request: Request): "bearer" | "session" =>
  request.headers.get("authorization")?.toLowerCase().startsWith("bearer ")
    ? "bearer"
    : "session";

export const POST = wrapRouteHandlerWithLogging(
  { routeId: "agent.access.requests.create", auth: { mode: "required", getSessionUser } },
  async (ctx, request, sessionUser) => {
    const via = viaOf(request);
    let canonical: string | undefined;
    try {
      canonical = resolveAgentApprovalOrigin();
    } catch {
      // A missing or malformed configured origin fails closed.
    }
    // agent-grants 0.11.1 lets a session ask; a cookie write must come from Poly's own origin.
    if (via === "session" && (!canonical || request.headers.get("origin") !== canonical)) {
      return send({ status: 403, body: { error: "invalid_origin" }, headers: { "cache-control": "no-store" } });
    }
    return send(
      await accessRequestCreateHttp(httpDeps(ctx.log), {
        via,
        principalUserId: sessionUser.id,
        body: await readJsonBody(request),
        origin: canonical ?? resolveAgentApprovalOrigin(),
        authority: getContainer().agentAuthority,
      })
    );
  }
);

export const GET = wrapRouteHandlerWithLogging(
  { routeId: "agent.access.requests.list", auth: { mode: "required", getSessionUser } },
  async (ctx, request, sessionUser) =>
    send(
      await accessRequestListHttp(httpDeps(ctx.log), {
        via: viaOf(request),
        principalUserId: sessionUser.id,
        authority: getContainer().agentAuthority,
      })
    )
);
