// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/account/copy-setup`
 * Purpose: GET reads the copy-trade setup of one authorized account (tracked targets, effective sizing policy, wallet safety caps).
 *   POST applies one copy-setup change (`poly.account.copy-setup-apply.v1`, story.5037 capability A): create, tune or disable a target.
 * Scope: Transport bindings only: zero queries and zero authorization of their own. GET runs through `executeAccountRead`; POST runs
 *   through `executeAccountWrite` and the one guarded handler the owner's legacy target routes also call.
 * Invariants:
 *   - ONE_DOOR: a session and a bearer reach the same handler; a delegate needs `poly.account:write` plus `account:read`, an allowlisted
 *     environment (candidate-a), and gets the ceiling, lease, own-rows-only and audit guards.
 *   - FAIL_CLOSED_NON_DISCLOSING: every denial is the same 404 as an absent account.
 * Side-effects: IO (via the capability plane)
 * Links: story.5037, task.1791071047, https://poly.cognidao.org/knowledge/copy-setup-write-capability
 * @public
 */

import {
  polyAccountReadCopySetupOperation,
  polyAccountWriteCopySetupApplyOperation,
} from "@cogni/poly-node-contracts";
import { getSessionUser } from "@/app/_lib/auth/session";
import { accountReadGetHandler } from "@/app/_lib/capability-plane/account-read-route";
import { accountWritePostHandler } from "@/app/_lib/capability-plane/account-write-route";
import { resolveAppDb } from "@/bootstrap/container";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import { sizingPolicyKindForTargetWallet } from "@/bootstrap/jobs/copy-trade-mirror.job";
import {
  ACCOUNT_READ_TERMINAL_EVENTS,
  ACCOUNT_WRITE_TERMINAL_EVENTS,
  algorithmImplementationRevision,
  copySetupAccountReadHandler,
  copySetupApplyHandler,
  copySetupExtra,
} from "@/features/capability-plane";
import { serverEnv } from "@/shared/env/server-env";

export const dynamic = "force-dynamic";

export const GET = wrapRouteHandlerWithLogging(
  {
    routeId: "poly.account.copy_setup",
    auth: { mode: "required", getSessionUser },
  },
  accountReadGetHandler({
    resolveDb: resolveAppDb,
    operation: polyAccountReadCopySetupOperation,
    eventName:
      ACCOUNT_READ_TERMINAL_EVENTS[polyAccountReadCopySetupOperation.id],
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

export const POST = wrapRouteHandlerWithLogging(
  {
    routeId: "poly.account.copy_setup_apply",
    auth: { mode: "required", getSessionUser },
  },
  accountWritePostHandler({
    resolveDb: resolveAppDb,
    resolveDeployEnvironment: () => serverEnv().DEPLOY_ENVIRONMENT,
    operation: polyAccountWriteCopySetupApplyOperation,
    eventName:
      ACCOUNT_WRITE_TERMINAL_EVENTS[polyAccountWriteCopySetupApplyOperation.id],
    handler: copySetupApplyHandler({
      resolveEffectiveKind: sizingPolicyKindForTargetWallet,
    }),
  }),
);
