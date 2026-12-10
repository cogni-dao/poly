// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/copy-trade/targets/[id]`
 * Purpose: HTTP DELETE/PATCH for one tracked Polymarket wallet. DELETE soft-deletes (`disabled_at`); PATCH replaces the per-target
 *          mirror policy. Per https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md.
 * Scope: Owner transports of `poly.account.copy-setup-apply.v1` (story.5037). Each resolves the row's account as the caller sees it
 *        (RLS-clamped), then calls the same executor and guarded handler as `POST /api/v1/poly/account/copy-setup`.
 * Invariants:
 *   - ONE_DOOR (story.5037): a granted bearer here gets exactly the outcome it gets on the new route: the environment allowlist, the
 *     ceiling, the lease, own-rows-only and the audit row. The credential never picks the guards.
 *   - TENANT_SCOPED: a row the caller cannot see, an absent row and a disabled row are the same 404.
 *   - SOFT_DELETE: DELETE writes `disabled_at`; history in `poly_copy_trade_fills` is kept.
 *   - SAFE_POLICY_ASSIGNMENT: PATCH carries the revision it read (`expected_mirror_activated_at`); a stale save is a 409
 *     (`stale_target_policy`). A successful save advances the revision and clears old position-gap baselines atomically.
 * Side-effects: IO (via the capability plane).
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md, work/items/task.0318, story.5037
 * @public
 */

import {
  polyAccountWriteCopySetupApplyOperation,
  polyCopyTradeTargetDeleteOperation,
  polyCopyTradeTargetUpdateOperation,
} from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountWriteRefusalResponse } from "@/app/_lib/capability-plane/account-write-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { sizingPolicyKindForTargetWallet } from "@/bootstrap/jobs/copy-trade-mirror.job";
import {
  ACCOUNT_WRITE_TERMINAL_EVENTS,
  copySetupApplyHandler,
  executeAccountWrite,
  resolveCopyTargetForPrincipal,
} from "@/features/capability-plane";
import { serverEnv } from "@/shared/env/server-env";
import type { RequestContext } from "@/shared/observability";

export const dynamic = "force-dynamic";

const notFound = () =>
  accountWriteRefusalResponse({ status: "not_found" });

/** Resolve the row's account as the caller sees it, then run the one guarded copy-setup write. */
async function applyToTarget(
  ctx: RequestContext,
  principalId: string,
  targetId: string,
  change: Record<string, unknown>,
) {
  const db = resolveAppDb();
  const row = await resolveCopyTargetForPrincipal(db, principalId, targetId);
  if (!row) return null;
  return executeAccountWrite({
    db,
    ctx,
    operation: polyAccountWriteCopySetupApplyOperation,
    principalId,
    rawInput: {
      ...change,
      billing_account_id: row.billingAccountId,
      target_wallet: row.targetWallet,
      target_id: targetId,
    },
    deployEnvironment: serverEnv().DEPLOY_ENVIRONMENT,
    eventName:
      ACCOUNT_WRITE_TERMINAL_EVENTS[polyAccountWriteCopySetupApplyOperation.id],
    handler: copySetupApplyHandler({
      resolveEffectiveKind: sizingPolicyKindForTargetWallet,
    }),
  });
}

export const DELETE = wrapRouteHandlerWithLogging<{
  params: Promise<{ id: string }>;
}>(
  {
    routeId: "poly.copy_trade.targets.delete",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, _request, sessionUser, context) => {
    if (!context) throw new Error("context required for dynamic routes");
    if (!sessionUser) throw new Error("sessionUser required");

    const { id } = await context.params;
    const parsed = polyCopyTradeTargetDeleteOperation.input.safeParse({ id });
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid target id", issues: parsed.error.issues },
        { status: 400 },
      );
    }

    const outcome = await applyToTarget(ctx, sessionUser.id, parsed.data.id, {
      action: "disable",
    });
    if (!outcome) return notFound();
    if (outcome.status !== "ok") return accountWriteRefusalResponse(outcome);

    return NextResponse.json(
      polyCopyTradeTargetDeleteOperation.output.parse({ deleted: true }),
    );
  },
);

export const PATCH = wrapRouteHandlerWithLogging<{
  params: Promise<{ id: string }>;
}>(
  {
    routeId: "poly.copy_trade.targets.update",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser, context) => {
    if (!context) throw new Error("context required for dynamic routes");
    if (!sessionUser) throw new Error("sessionUser required");

    const { id } = await context.params;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const parsed = polyCopyTradeTargetUpdateOperation.input.safeParse({
      ...(typeof body === "object" && body !== null ? body : {}),
      id,
    });
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid input", issues: parsed.error.issues },
        { status: 400 },
      );
    }

    // PATCH carries the complete next policy. This makes selection explicit
    // and prevents a hidden stored kind from changing how visible knobs behave.
    const { id: targetId, ...policy } = parsed.data;
    // A delegate's lease rides on the body too (`lease_seconds`), so old and new routes take the same input.
    const leaseSeconds =
      typeof body === "object" &&
      body !== null &&
      "lease_seconds" in body
        ? (body as { lease_seconds?: unknown }).lease_seconds
        : undefined;
    const outcome = await applyToTarget(ctx, sessionUser.id, targetId, {
      ...policy,
      action: "set",
      ...(leaseSeconds !== undefined ? { lease_seconds: leaseSeconds } : {}),
    });
    if (!outcome) return notFound();
    if (outcome.status !== "ok") return accountWriteRefusalResponse(outcome);

    return NextResponse.json(
      polyCopyTradeTargetUpdateOperation.output.parse({
        target: outcome.data.target,
      }),
    );
  },
);
