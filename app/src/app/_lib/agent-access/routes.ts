// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/_lib/agent-access/routes`
 * Purpose: The route builder the account owner's own agent access table shares (`/api/v1/agent-access/mine` and its preview). It resolves the caller (a
 *   session or a bearer, SAME_DOOR), then hands the call to its `@cogni/agent-grants/http` core.
 * Scope: Next-side wiring only. The wrapper owns auth (401 when no caller); every status and body comes from the core.
 * Invariants:
 *   - SAME_DOOR (node-template bug.0112, agent-grants 0.15.1): a session and a bearer reach the same core and the same one gate (`canApprove`). An agent that
 *     registered owns its account and decides on it with its own key; a person decides with a session. A key reaches only rows on accounts its principal owns.
 *   - VIA_FROM_VERIFIED_TOKEN: the credential kind comes from the verified bearer token (`resolveRequestActorKind`), never from the raw header.
 *   - SESSION_POST_ORIGIN: a session write needs Poly's canonical Origin (`sessionWriteOriginRefusal`), checked before the body is read.
 * Side-effects: none at import
 * @internal
 */

import { type AgentAccessAuthority, type MineCall, mineHttp } from "@cogni/agent-grants/http";

import { httpDeps, readJsonBody, send } from "@/app/_lib/agent-access/respond";
import { resolveRequestActorKind } from "@/app/_lib/auth/request-identity";
import { getSessionUser } from "@/app/_lib/auth/session";
import { sessionWriteOriginRefusal } from "@/app/_lib/auth/session-origin";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";

/** The owner's own table: the caller is the approver and its own account is the account. A body never names either. */
export function mineRoute(routeId: string, call: MineCall, withBody: boolean) {
  return wrapRouteHandlerWithLogging({ routeId, auth: { mode: "required", getSessionUser } }, async (ctx, request, caller) => {
    const via = (await resolveRequestActorKind(caller.id)) === "agent" ? "bearer" : "session";
    // SESSION_POST_ORIGIN: a session write must come from Poly's own page; a bearer skips it.
    const refused = sessionWriteOriginRefusal(request, via);
    if (refused) return refused;
    const authority: AgentAccessAuthority = getContainer().agentAuthority;
    return send(
      await mineHttp(httpDeps(ctx.log), call, {
        me: { userId: caller.id, admin: null },
        via,
        ...(withBody ? { body: await readJsonBody(request) } : {}),
        authority,
      })
    );
  });
}
