// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/wallet/grants`
 * Purpose: HTTP GET for the calling user's active wallet-grants row. Read returns `{configured, connected, grant}`.
 * Scope: Thin route shell — delegate to facade. No DB access here. Read-only: there is no write method, so PUT answers 405 (grant-custody-limit-homes, subtask.5014).
 * Invariants:
 *   - TENANT_SCOPED: facade reads via `withTenantScope(appDb, sessionUser.id)`. Tenant comes from session, never the wire.
 *   - READ_ONLY: only provisioning and revoke write a grant; money limits are the assignment guard `risk` set through `poly.account:write`.
 *   - SAFE_SUCCESS_SHAPE: GET returns 200 with `connected: false` for users without an active grant — never 404.
 * Side-effects: IO via facade.
 * Links: https://poly.cognidao.org/knowledge/grant-custody-limit-homes,
 *        nodes/poly/packages/node-contracts/src/poly.wallet.grants.v1.contract.ts,
 *        nodes/poly/app/src/app/_facades/poly/wallet-grants.server.ts
 * @public
 */

import {
  type PolyWalletGrantsGetOutput,
  polyWalletGrantsGetOperation,
} from "@cogni/poly-node-contracts";
import { NextResponse } from "next/server";
import { getWalletGrantsFacade } from "@/app/_facades/poly/wallet-grants.server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";

export const dynamic = "force-dynamic";

export const GET = wrapRouteHandlerWithLogging(
  {
    routeId: "poly.wallet.grants.read",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, _request, sessionUser) => {
    if (!sessionUser) throw new Error("sessionUser required");
    const result: PolyWalletGrantsGetOutput = await getWalletGrantsFacade(
      sessionUser,
      ctx.log
    );
    return NextResponse.json(polyWalletGrantsGetOperation.output.parse(result));
  }
);
