// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/agent/access-requests`
 * Purpose: An agent (bearer) or a signed-in person (session) asks for a permission for itself (POST) and lists its own asks per account (GET). This is the external grant path:
 *   the ask is an OFF row; the approver's click (the account owner on `/profile` for `account:read`, a node admin in Admin for a node permission) turns it on.
 * Scope: HTTP validation, the session Origin rule, and delegation to the agent authority (`@cogni/agent-grants/http`). No authority logic.
 * Invariants:
 *   - ASK_RETURNS_ONE_LINK: a waiting ask returns `approvalUrl`: a one-time link (24 hours, a new token on every ask) to `/profile` for an account permission
 *     or `/admin/ai-access` for a node permission, picked by the permission's declared kind. The origin comes from deployment config only (`resolveAgentApprovalOrigin`).
 *   - VIA_FROM_VERIFIED_TOKEN: the plane comes from the verified bearer token (`resolveRequestActorKind`), never from the raw header.
 *   - SESSION_POST_ORIGIN: a session ask needs Poly's canonical Origin; a missing or bad config fails closed (`sessionWriteOriginRefusal`, shared with the mine routes; node-template #481, bug.0112).
 *   - SELF_REQUEST_ONLY: the caller's own user id is the principal and the requester. The body never names another agent.
 *   - NO_SELF_APPROVAL: the ask writes a row with no approver; it opens no lock.
 *   - NODE_DECLARED_SCOPES: an undeclared scope is 400 `invalid_scope`; a scope no route an outside agent can call uses is 400 `no_external_door`.
 *   - The ask door is open by design: any authenticated caller may ask with no prior grant.
 * Side-effects: IO (service-role database write and read)
 * Links: https://node-template.cognidao.org/knowledge/grant-account-outside-ai
 * @public
 */

import {
  accessRequestCreateHttp,
  accessRequestListHttp,
} from "@cogni/agent-grants/http";

import { httpDeps, readJsonBody, send } from "@/app/_lib/agent-access/respond";
import { resolveRequestActorKind } from "@/app/_lib/auth/request-identity";
import { getSessionUser } from "@/app/_lib/auth/session";
import { sessionWriteOriginRefusal } from "@/app/_lib/auth/session-origin";
import { resolveAgentApprovalOrigin } from "@/app/_lib/approval-origin";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The plane is the verified identity: a valid bearer token is "bearer"; anything the resolver accepted otherwise is a session. */
const viaOf = async (userId: string): Promise<"bearer" | "session"> =>
  (await resolveRequestActorKind(userId)) === "agent" ? "bearer" : "session";

export const POST = wrapRouteHandlerWithLogging(
  { routeId: "agent.access.requests.create", auth: { mode: "required", getSessionUser } },
  async (ctx, request, sessionUser) => {
    const via = await viaOf(sessionUser.id);
    // A session may ask; a cookie write must come from Poly's own origin (the one shared check).
    const refused = sessionWriteOriginRefusal(request, via);
    if (refused) return refused;
    // The bearer path still needs the configured origin to build the approval link.
    let canonical: string | undefined;
    try {
      canonical = resolveAgentApprovalOrigin();
    } catch {
      // A missing or malformed configured origin fails closed.
    }
    if (!canonical) {
      return send({ status: 503, body: { error: "origin_unconfigured" }, headers: { "cache-control": "no-store" } });
    }
    return send(
      await accessRequestCreateHttp(httpDeps(ctx.log), {
        via,
        principalUserId: sessionUser.id,
        body: await readJsonBody(request),
        origin: canonical,
        authority: getContainer().agentAuthority,
      })
    );
  }
);

export const GET = wrapRouteHandlerWithLogging(
  { routeId: "agent.access.requests.list", auth: { mode: "required", getSessionUser } },
  async (ctx, _request, sessionUser) =>
    send(
      await accessRequestListHttp(httpDeps(ctx.log), {
        via: await viaOf(sessionUser.id),
        principalUserId: sessionUser.id,
        authority: getContainer().agentAuthority,
      })
    )
);
