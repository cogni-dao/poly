// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/_facades/poly/wallet-grants.server`
 * Purpose: Server-side facade that powers `GET /api/v1/poly/wallet/grants`. Reads the calling user's active `polyWalletGrants` row under tenant-scoped RLS (`withTenantScope(appDb, userId)`) and maps DB row → contract DTO.
 * Scope: Server-only, read-only. Does not provision grants (that's `provisionWithGrant` at wallet onboarding), does not edit them, and does not enforce caps at place-time (that's `authorizeIntent`).
 * Invariants:
 *   - TENANT_SCOPED: every read goes through `withTenantScope(appDb, sessionUser.id)`. The route never accepts a `billing_account_id` from the wire; tenant comes from the session.
 *   - NEWEST_ACTIVE_GRANT: selects the newest non-revoked, unexpired grant of the tenant. A tenant with a paper and a live connection holds one grant each; this read does not say which connection it belongs to (task.1791071196 slice 2).
 *   - READ_ONLY: no grant write lives here. The removed PUT overwrote caps on every active grant of the tenant, enrolled experiment fences included (grant-custody-limit-homes, subtask.5014).
 * Side-effects: IO (Postgres reads via appDb).
 * Notes: facades own DTO mapping (DB row → contract), routes own HTTP shape.
 * Links: https://poly.cognidao.org/knowledge/grant-custody-limit-homes,
 *        nodes/poly/packages/db-schema/src/wallet-grants.ts,
 *        nodes/poly/packages/node-contracts/src/poly.wallet.grants.v1.contract.ts,
 *        task.0347
 * @public
 */

import { withTenantScope } from "@cogni/db-client";
import { toUserId, userActor } from "@cogni/ids";
import type { SessionUser } from "@cogni/node-shared/auth/session";
import { polyWalletGrants } from "@cogni/poly-db-schema";
import type { PolyWalletGrantsGetOutput } from "@cogni/poly-node-contracts";
import { and, desc, gt, isNull, or, sql } from "drizzle-orm";
import type { Logger } from "pino";

import { resolveAppDb } from "@/bootstrap/container";
import {
  getPolyTraderWalletAdapter,
  WalletAdapterUnconfiguredError,
} from "@/bootstrap/poly-trader-wallet";

interface ActiveGrantRow {
  id: string;
  per_order_usdc_cap: number;
  daily_usdc_cap: number;
  hourly_fills_cap: number;
}

function rowToContract(row: {
  id: string;
  perOrderUsdcCap: string;
  dailyUsdcCap: string;
  hourlyFillsCap: number;
}): ActiveGrantRow {
  return {
    id: row.id,
    per_order_usdc_cap: Number(row.perOrderUsdcCap),
    daily_usdc_cap: Number(row.dailyUsdcCap),
    hourly_fills_cap: row.hourlyFillsCap,
  };
}

function isConfigured(logger: Logger): boolean {
  try {
    getPolyTraderWalletAdapter(logger);
    return true;
  } catch (err) {
    if (err instanceof WalletAdapterUnconfiguredError) return false;
    throw err;
  }
}

const activeWhere = and(
  isNull(polyWalletGrants.revokedAt),
  or(
    isNull(polyWalletGrants.expiresAt),
    gt(polyWalletGrants.expiresAt, sql`now()`)
  )
);

export async function getWalletGrantsFacade(
  sessionUser: SessionUser,
  logger: Logger
): Promise<PolyWalletGrantsGetOutput> {
  if (!isConfigured(logger)) {
    return { configured: false, connected: false, grant: null };
  }
  const actor = userActor(toUserId(sessionUser.id));
  const db = resolveAppDb();
  const grant = await withTenantScope(db, actor, async (tx) => {
    const [row] = await tx
      .select({
        id: polyWalletGrants.id,
        perOrderUsdcCap: polyWalletGrants.perOrderUsdcCap,
        dailyUsdcCap: polyWalletGrants.dailyUsdcCap,
        hourlyFillsCap: polyWalletGrants.hourlyFillsCap,
      })
      .from(polyWalletGrants)
      .where(activeWhere)
      .orderBy(desc(polyWalletGrants.createdAt))
      .limit(1);
    return row ? rowToContract(row) : null;
  });
  return {
    configured: true,
    connected: grant !== null,
    grant,
  };
}
