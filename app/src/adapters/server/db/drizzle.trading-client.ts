// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/drizzle.trading-client`
 * Purpose: Lazy service-role pool for the order-placement hot path (bug.5129), so
 *   placement statements never queue behind job and writer scans on the shared
 *   service pool.
 * Scope: Connection only. Callers: `authorizeIntent`, the execution-venue lookup,
 *   and the order ledger's per-order mark / error / cancel writes.
 * Invariants:
 *   - HOT_PATH_ONLY: short, indexed, single-row (or one bounded cap-window) statements.
 *     Never a scan, a planner read or a research read; those stay on the shared pools.
 *   - NO_NESTED_ACQUIRE: no caller holds a transaction on another pool while it waits
 *     for this one, and no caller nests a second acquisition of this pool inside its
 *     own transaction (one connection would deadlock).
 *   - BOUNDED_STATEMENTS: every statement carries TRADING_POOL_STATEMENT_TIMEOUT_MS
 *     (also lock and idle-in-transaction timeouts), so one stuck statement cannot hold
 *     the only connection. A timeout fails closed: authorize denies
 *     `backend_unreachable`, the ledger writes fall back to the service pool.
 *   - FITS_THE_ROLE: the size comes from `resolveServiceRoleBudgetFromEnv().tradingMax`
 *     (`service-role-budget.ts`), counted in the same service_poly per-pod total.
 *   - IDENTICAL_WHEN_OFF: `tradingMax` 0 returns the shared service pool itself.
 *   - ANY_POD_MAY_OPEN: the venue lookup also serves two HTTP routes (wallet refresh,
 *     position close), so a non-leader pod can open the pool briefly; it idles out
 *     after TRADING_POOL_IDLE_TIMEOUT_SECONDS.
 *   - ONE_PER_PROCESS (bug.5066): held in the process registry.
 * Side-effects: IO (database connections) - only on first query.
 * Links: work/items/bug.5129, hub poly-runtime-budgets
 * @internal
 */

import type { Database } from "@cogni/db-client";
import { createServiceTradingDbClient } from "@cogni/db-client/service";

import { serverEnv } from "@/shared/env";
import { processSingleton } from "@/shared/util/process-singleton";

import {
  getServiceDb,
  logServicePoolConfigured,
  resolveServiceRoleBudgetFromEnv,
} from "./drizzle.service-client";

/** Statement, lock and idle-in-transaction timeout on the trading pool. */
export const TRADING_POOL_STATEMENT_TIMEOUT_MS = 5_000;
/** An idle trading connection hands its role slot back after this many seconds. */
export const TRADING_POOL_IDLE_TIMEOUT_SECONDS = 20;

export function getTradingDb(): Database {
  const budget = resolveServiceRoleBudgetFromEnv();
  if (budget.tradingMax < 1) return getServiceDb();
  return processSingleton("db.service-trading", () => {
    const env = serverEnv();
    const db = createServiceTradingDbClient(env.DATABASE_SERVICE_URL, {
      max: budget.tradingMax,
      idleTimeoutSeconds: TRADING_POOL_IDLE_TIMEOUT_SECONDS,
      statementTimeoutMs: TRADING_POOL_STATEMENT_TIMEOUT_MS,
    });
    logServicePoolConfigured("service_trading", budget.tradingMax, budget);
    return db;
  });
}
