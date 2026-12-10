// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/copy-trade/targets`
 * Purpose: HTTP GET (list) + POST (create) for the calling user's tracked Polymarket
 *          wallets. Per https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md.
 * Scope: GET is the owner transport for `poly.account.copy-setup.v1`; POST is the
 *        owner transport for `poly.account.copy-setup-apply.v1` (story.5037): it names
 *        the account and calls the same guarded handler as
 *        `POST /api/v1/poly/account/copy-setup`. No query and no authorization here.
 * Invariants:
 *   - ONE_DOOR (story.5037): a session and a bearer reach the same handler through
 *     `executeAccountWrite`; a delegated caller gets the environment allowlist, the
 *     ceiling, the lease, own-rows-only and the audit row here exactly as on the new route.
 *   - SUBJECT_IS_NOT_CALLER: an optional `billing_account_id` names the account. Omitted,
 *     the account is the single one the principal can reach for `poly.account:write`
 *     (owned ∪ granted); several reachable accounts are a 400 (fail closed). A principal
 *     with no account at all gets one created, as before (the owner's first target).
 *   - EXISTING_ROW_RETURNED: POSTing an already-tracked wallet returns the row unchanged.
 *   - NO_KILL_SWITCH (bug.0438): the act of having an active target row IS the user's opt-in.
 * Side-effects: IO (via the capability plane).
 * Notes: DELETE/PATCH live in `[id]/route.ts`.
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/poly-tenant-and-collateral.md, work/items/task.0318, story.5037
 * @public
 */

import { toUserId } from "@cogni/ids";
import {
  polyAccountReadCopySetupOwnerOperation,
  polyAccountWriteCopySetupApplyOperation,
  polyCopyTradeTargetCreateOperation,
} from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { accountWriteRefusalResponse } from "@/app/_lib/capability-plane/account-write-route";
import { getContainer, resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { sizingPolicyKindForTargetWallet } from "@/bootstrap/jobs/copy-trade-mirror.job";
import {
  ACCOUNT_READ_TERMINAL_EVENTS,
  ACCOUNT_WRITE_TERMINAL_EVENTS,
  algorithmImplementationRevision,
  copySetupAccountReadHandler,
  copySetupApplyHandler,
  copySetupExtra,
  executeAccountWrite,
  resolveCopyTargetCreateAccount,
} from "@/features/capability-plane";
import { serverEnv } from "@/shared/env/server-env";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/poly/copy-trade/targets — owner transport for the same typed
 * copy-setup capability approved agents read. It adds no owner-only query.
 */
export const GET = wrapRouteHandlerWithLogging(
  {
    routeId: "poly.copy_trade.targets.list",
    auth: { mode: "required", getSessionUser },
  },
  accountReadGetHandler({
    resolveDb: resolveAppDb,
    operation: polyAccountReadCopySetupOwnerOperation,
    eventName:
      ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadCopySetupOwnerOperation.id],
    createRequestBinding: () => ({
      handler: copySetupAccountReadHandler({
        resolveEffectiveKind: sizingPolicyKindForTargetWallet,
        implementationRevision: algorithmImplementationRevision(
          serverEnv().APP_BUILD_SHA,
        ),
      }),
      extra: copySetupExtra,
    }),
  }),
);

/**
 * POST /api/v1/poly/copy-trade/targets — add a tracked wallet. Owner transport of
 * `poly.account.copy-setup-apply.v1` with `action: "set"` and
 * `if_exists: "return_existing"`.
 */
export const POST = wrapRouteHandlerWithLogging(
  {
    routeId: "poly.copy_trade.targets.create",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser) => {
    if (!sessionUser) throw new Error("sessionUser required");

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const parsed = polyCopyTradeTargetCreateOperation.input.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid input", issues: parsed.error.issues },
        { status: 400 },
      );
    }

    const db = resolveAppDb();
    // A named account goes straight to the executor, which authorizes it (an unauthorized one is the same 404 as on the new route).
    const subject = parsed.data.billing_account_id
      ? ({ kind: "resolved", accountId: parsed.data.billing_account_id } as const)
      : await resolveCopyTargetCreateAccount(db, sessionUser.id);
    if (subject.kind === "ambiguous") {
      return NextResponse.json(
        {
          error: "invalid_input",
          code: "account_ambiguous",
          message:
            "This principal can write more than one account; name billing_account_id on POST /api/v1/poly/account/copy-setup.",
        },
        { status: 400 },
      );
    }
    const accountId =
      subject.kind === "resolved"
        ? subject.accountId
        : (
            await getContainer()
              .accountsForUser(toUserId(sessionUser.id))
              .getOrCreateBillingAccountForUser({ userId: sessionUser.id })
          ).id;

    const outcome = await executeAccountWrite({
      db,
      ctx,
      operation: polyAccountWriteCopySetupApplyOperation,
      principalId: sessionUser.id,
      rawInput: {
        ...parsed.data,
        billing_account_id: accountId,
        action: "set",
        if_exists: "return_existing",
      },
      deployEnvironment: serverEnv().DEPLOY_ENVIRONMENT,
      eventName:
        ACCOUNT_WRITE_TERMINAL_EVENTS[
          polyAccountWriteCopySetupApplyOperation.id
        ],
      handler: copySetupApplyHandler({
        resolveEffectiveKind: sizingPolicyKindForTargetWallet,
      }),
    });
    if (outcome.status !== "ok") return accountWriteRefusalResponse(outcome);

    return NextResponse.json(
      polyCopyTradeTargetCreateOperation.output.parse({
        target: outcome.data.target,
      }),
      { status: 201 },
    );
  },
);
