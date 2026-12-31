// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/work/items/[id]/merge-readiness/route`
 * Purpose: GET work-item and artifact merge-readiness receipt (`work.merge-readiness.v1`)
 *   for operator merge gating.
 * Scope: Auth + `work.merge_readiness` (`work_item:read`) grant check, then delegates
 *   evaluation to `handleWorkItemMergeReadiness` from `@cogni/work-items`.
 * Invariants:
 *   - SAME_DOOR: bearer callers (including `merge-gate` service assertions) need a live
 *     `work_item:read` grant toggled On in `/admin/ai-access`; signed-in humans pass.
 *   - ONE_TERMINAL_LOG: emits `EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ` once per call.
 *   - FAIL_CLOSED: missing artifact store or authz outage returns 503.
 * Side-effects: IO (Doltgres reads, grant authorization read, structured log)
 * Links: https://node-template.cognidao.org/knowledge/node-service-enrollment
 * @public
 */

import {
  HISTORY_READ_ROWS,
  type HistoryEntry,
  handleWorkItemMergeReadiness,
  type MergeReadinessWorkAuthor,
  toWorkItemId,
} from "@cogni/work-items";
import { NextResponse } from "next/server";
import { resolveRequestActorKind } from "@/app/_lib/auth/request-identity";
import { getSessionUser } from "@/app/_lib/auth/session";
import { getContainer } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { EVENT_NAMES, logEvent } from "@/shared/observability";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_HISTORY_PAGES = 10;

async function resolveWorkAuthor(
  store: {
    historyPage?: (
      id: ReturnType<typeof toWorkItemId>,
      options: { readonly cursor?: string | undefined; readonly limit: number }
    ) => Promise<{
      readonly entries: readonly Pick<
        HistoryEntry,
        "actor" | "actorKind" | "run" | "diff"
      >[];
      readonly nextCursor: string | null;
    }>;
  },
  id: string
): Promise<MergeReadinessWorkAuthor | null> {
  if (typeof store.historyPage !== "function") {
    throw new Error("work-item historyPage is unavailable");
  }
  const itemId = toWorkItemId(id);
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex++) {
    const page = await store.historyPage(
      itemId,
      cursor !== undefined
        ? { cursor, limit: HISTORY_READ_ROWS }
        : { limit: HISTORY_READ_ROWS }
    );
    for (const entry of page.entries) {
      const statusDiff = entry.diff.status;
      if (
        statusDiff?.before === "needs_implement" &&
        statusDiff?.after === "needs_implementation_review"
      ) {
        if (!entry.actor) return null;
        return {
          actor: entry.actor,
          ...(entry.actorKind !== undefined
            ? { actorKind: entry.actorKind }
            : {}),
          ...(entry.run?.id !== undefined ? { runId: entry.run.id } : {}),
          ...(entry.run?.kind !== undefined ? { runKind: entry.run.kind } : {}),
        };
      }
    }
    if (page.nextCursor === null) return null;
    if (seenCursors.has(page.nextCursor)) {
      throw new Error("work-item history cursor did not advance");
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error("work-item history page cap exceeded");
}

export const GET = wrapRouteHandlerWithLogging<{
  params: Promise<{ id: string }>;
}>(
  {
    routeId: "work.items.merge_readiness",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser, context) => {
    if (!sessionUser) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    if (!context) throw new Error("context required for dynamic routes");
    const { id } = await context.params;
    const startedAt = Date.now();
    const container = getContainer();

    const via =
      (await resolveRequestActorKind(sessionUser.id)) === "agent"
        ? "bearer"
        : "session";
    const decision = await container.agentAuthority.authorizeRoute({
      toolId: "work.merge_readiness",
      routeId: ctx.routeId,
      userId: sessionUser.id,
      via,
    });
    if (decision.decision !== "allow") {
      const status = decision.code === "authz_unavailable" ? 503 : 403;
      const errorCode =
        decision.code === "authz_unavailable"
          ? "authz_unavailable"
          : "policy_denied";
      logEvent(ctx.log, EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ, {
        reqId: ctx.reqId,
        routeId: ctx.routeId,
        status,
        outcome: "refused",
        workItemId: id,
        errorCode,
        durationMs: Date.now() - startedAt,
      });
      return NextResponse.json(
        { error: errorCode, code: errorCode },
        { status, headers: { "cache-control": "no-store" } }
      );
    }

    if (!container.workItemArtifacts) {
      logEvent(ctx.log, EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ, {
        reqId: ctx.reqId,
        routeId: ctx.routeId,
        status: 503,
        outcome: "error",
        workItemId: id,
        errorCode: "merge_readiness_unavailable",
        durationMs: Date.now() - startedAt,
      });
      return NextResponse.json(
        {
          error: "merge_readiness_unavailable",
          errorCode: "merge_readiness_unavailable",
        },
        { status: 503 }
      );
    }

    const params = new URL(request.url).searchParams;
    const knowledgePort = container.knowledgeStorePort;
    const { status, body, log } = await handleWorkItemMergeReadiness(
      {
        nodeId: container.nodeId,
        items: container.doltgresWorkItems,
        artifacts: container.workItemArtifacts.artifacts,
        ...(knowledgePort
          ? {
              knowledgeExists: async (atomId: string) =>
                (await knowledgePort.getKnowledge(atomId)) !== null,
            }
          : {}),
        resolveWorkAuthor: (itemId) =>
          resolveWorkAuthor(container.doltgresWorkItems, itemId),
        ...(container.workItemRankPolicy !== undefined
          ? { rankPolicy: container.workItemRankPolicy }
          : {}),
      },
      id,
      { prUrl: params.get("prUrl"), headSha: params.get("headSha") }
    );

    const { event: _event, errorName, ...fields } = log;
    logEvent(ctx.log, EVENT_NAMES.WORK_ITEMS_MERGE_READINESS_READ, {
      reqId: ctx.reqId,
      routeId: ctx.routeId,
      ...fields,
      ...(errorName !== undefined ? { errorName } : {}),
      durationMs: Date.now() - startedAt,
    });
    if (errorName !== undefined) {
      ctx.log.warn({ errorName }, "work.items.merge_readiness_unavailable");
    }
    return NextResponse.json(body, { status });
  }
);
