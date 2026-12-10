// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/api/v1/poly/copy-test-wallet/orders`
 * Purpose: HTTP POST — make `copy_test_wallet` place one FOK market order on
 *   Polymarket, so the candidate flagship has a real target fill to copy (story.5037).
 * Scope: Transport only. Rules: `@features/copy-test-wallet/policy`; signer:
 *   `@bootstrap/capabilities/copy-test-wallet`.
 * Invariants:
 *   - CANDIDATE_A_ONLY: other environments answer 404, the same as an absent route.
 *   - AUTHENTICATED: a session or agent bearer is required. Any authenticated caller
 *     may trade the wallet, because funds cannot leave it (FUNDS_STAY_IN_WALLET) and
 *     the caps bound spread and fees.
 *   - ONE_TERMINAL_EVENT: every request logs `poly.copy_test_wallet.order` once.
 * Side-effects: IO (Privy, Polymarket CLOB and Data API).
 * Links: knowledge `copy-test-wallet` (poly hub), story.5037
 * @public
 */

import { NextResponse } from "next/server";
import { getSessionUser } from "@/app/_lib/auth/session";
import { wrapRouteHandlerWithLogging } from "@/bootstrap/http";
import {
  countCopyTestTradesToday,
  placeCopyTestOrder,
} from "@/bootstrap/capabilities/copy-test-wallet";
import {
  COPY_TEST_WALLET,
  copyTestOrderRequestSchema,
  copyTestWalletAllowed,
  dailyCapReached,
} from "@/features/copy-test-wallet/policy";
import { serverEnv } from "@/shared/env/server-env";
import { EVENT_NAMES } from "@/shared/observability/events";

export const dynamic = "force-dynamic";

export const POST = wrapRouteHandlerWithLogging(
  {
    routeId: "poly.copy_test_wallet.orders",
    auth: { mode: "required", getSessionUser },
  },
  async (ctx, request, sessionUser) => {
    const env = serverEnv();
    const log = (phase: string, extra: Record<string, unknown> = {}) =>
      ctx.log.info(
        {
          event: EVENT_NAMES.POLY_COPY_TEST_WALLET_ORDER,
          phase,
          caller_user_id: sessionUser?.id,
          wallet: COPY_TEST_WALLET.depositWalletAddress,
          ...extra,
        },
        EVENT_NAMES.POLY_COPY_TEST_WALLET_ORDER
      );

    if (!copyTestWalletAllowed(env.DEPLOY_ENVIRONMENT)) {
      log("denied", { reason: "environment" });
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    const appId = env.COPY_TEST_WALLET_PRIVY_APP_ID;
    const appSecret = env.COPY_TEST_WALLET_PRIVY_APP_SECRET;
    const polygonRpcUrl = env.POLYGON_RPC_URL;
    if (!appId || !appSecret || !polygonRpcUrl) {
      log("denied", { reason: "not_configured" });
      return NextResponse.json({ error: "not_configured" }, { status: 503 });
    }

    const parsed = copyTestOrderRequestSchema.safeParse(
      await request.json().catch(() => null)
    );
    if (!parsed.success) {
      log("denied", { reason: "invalid_request" });
      return NextResponse.json(
        { error: "invalid_request", issues: parsed.error.issues },
        { status: 400 }
      );
    }

    let tradesToday: number;
    try {
      tradesToday = await countCopyTestTradesToday(new Date());
    } catch (err: unknown) {
      log("denied", {
        reason: "cap_unavailable",
        err: err instanceof Error ? err.message : String(err),
      });
      return NextResponse.json({ error: "cap_unavailable" }, { status: 503 });
    }
    if (dailyCapReached(tradesToday)) {
      log("denied", { reason: "daily_cap", trades_today: tradesToday });
      return NextResponse.json({ error: "daily_cap" }, { status: 429 });
    }

    try {
      const result = await placeCopyTestOrder(
        { privyAppId: appId, privyAppSecret: appSecret, polygonRpcUrl },
        parsed.data
      );
      log(result.ok ? "ok" : "rejected", {
        side: parsed.data.side,
        token_id: parsed.data.token_id,
        ...(result.ok
          ? { order_id: result.orderId, status: result.status }
          : { code: result.code }),
      });
      return NextResponse.json(
        { wallet: COPY_TEST_WALLET.depositWalletAddress, ...result },
        { status: result.ok ? 200 : 422 }
      );
    } catch (err: unknown) {
      log("error", { err: err instanceof Error ? err.message : String(err) });
      return NextResponse.json({ error: "order_failed" }, { status: 502 });
    }
  }
);
