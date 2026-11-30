// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { composeAgentRoutes } from "@cogni/agent-grants";
import { NextResponse } from "next/server";
import { resolveRequestActorKind } from "@/app/_lib/auth/request-identity";
import { getContainer } from "@/bootstrap/container";

/** Check the published tool twin using the authenticated request's principal. */
export async function workItemWriteRefusal(
  userId: string,
  toolId: "core__work_item_update" | "core__work_item_artifact_record",
  routeId: "work.items.patch" | "work.items.artifacts.create",
): Promise<NextResponse | null> {
  try {
    const twin = composeAgentRoutes().sameDoorRoutes[toolId];
    if (!twin?.routes.includes(routeId)) {
      return NextResponse.json({ error: "authz_unavailable" }, { status: 503 });
    }
    const kind = await resolveRequestActorKind(userId);
    const decision = await getContainer().agentAuthority.authorizeRoute({
      toolId, routeId, userId, via: kind === "agent" ? "bearer" : "session",
    });
    if (decision.decision === "allow") return null;
    const unavailable = decision.code === "authz_unavailable";
    return NextResponse.json(
      { error: unavailable ? "authz_unavailable" : "authz_denied" },
      { status: unavailable ? 503 : 403 },
    );
  } catch {
    return NextResponse.json({ error: "authz_unavailable" }, { status: 503 });
  }
}
