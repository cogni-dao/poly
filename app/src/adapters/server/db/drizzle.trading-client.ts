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
 *   - FITS_THE_ROLE: the size comes from `resolveServiceRoleBudgetFromEnv().tradingMax`
 *     (`service-role-budget.ts`), counted in the same service_poly per-pod total.
 *   - IDENTICAL_WHEN_OFF: `tradingMax` 0 (unlisted DEPLOY_ENVIRONMENT, or
 *     DB_TRADING_POOL_MAX=0) returns the shared service pool itself.
 *   - ONE_PER_PROCESS (bug.5066): held in the process registry.
 * Side-effects: IO (database connections) - only on first query.
 * Links: work/items/bug.5129, hub poly-runtime-budgets
 * @internal
 */

import * as fullSchema from "@cogni/db-schema";
import type { Database } from "@cogni/db-client";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { serverEnv } from "@/shared/env";
import { processSingleton } from "@/shared/util/process-singleton";

import {
  getServiceDb,
  logServicePoolConfigured,
  resolveServiceRoleBudgetFromEnv,
} from "./drizzle.service-client";

/** Postgres `application_name` of the trading pool, visible in pg_stat_activity. */
export const TRADING_POOL_APPLICATION_NAME = "cogni_service_trading";

export function getTradingDb(): Database {
  const budget = resolveServiceRoleBudgetFromEnv();
  if (budget.tradingMax < 1) return getServiceDb();
  return processSingleton("db.service-trading", () => {
    const env = serverEnv();
    const client = postgres(env.DATABASE_SERVICE_URL, {
      max: budget.tradingMax,
      // An idle trading connection hands its role slot back after 20 s.
      idle_timeout: 20,
      connect_timeout: 10,
      connection: { application_name: TRADING_POOL_APPLICATION_NAME },
    });
    const db = drizzle(client, { schema: fullSchema }) as unknown as Database;
    logServicePoolConfigured("service_trading", budget.tradingMax, budget);
    return db;
  });
}
