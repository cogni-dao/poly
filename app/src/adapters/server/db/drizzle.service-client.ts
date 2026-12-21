// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/db/drizzle.service-client`
 * Purpose: Lazy service-role database singleton (BYPASSRLS).
 * Scope: Wraps createServiceDbClient with env-derived connection string. Does not handle app-role access or tenant scoping.
 * Invariants:
 * - MUST NOT be imported from general src/ code (enforced by dependency-cruiser)
 * - Only auth.ts and explicitly-allowed files may import this
 * Side-effects: IO (database connections) - only on first access
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/database-rls.md
 * @internal
 */

import type { Database } from "@cogni/db-client";
import { createServiceDbClient } from "@cogni/db-client/service";

import { getNodeId } from "@/shared/config/repoSpec.server";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";
import { processSingleton } from "@/shared/util/process-singleton";

import { createPoolUtilization } from "./pool-utilization";
import { registerServicePoolHealth } from "./service-pool-health";

import {
  resolveServiceRoleBudget,
  resolveTradingPoolRequest,
  type ServiceRoleBudget,
} from "./service-role-budget";

/**
 * Shared-tier defaults when the operator injects no `runtimePoolLimits`
 * (`shared-default-v1`: service role 4): service 1 + read 1 + leader 1 = 3, one spare.
 */
export const SHARED_TIER_SERVICE_POOL_MAX = 1;
export const SHARED_TIER_READ_POOL_MAX = 1;

// Lazy service-role connection (BYPASSRLS) for auth, workers, and bootstrap.
// DATABASE_SERVICE_URL is required in all environments (no fallback).
// Read-path service queries use the separate pool in drizzle.service-read-client.ts.
// ONE_PER_PROCESS (bug.5066): held in the process registry, not a module variable.

/**
 * Per-pod service_poly budget (bug.5064): the service pool, the read pool and the
 * leader connection all draw from role service_poly. The operator catalog
 * `database.<env>.runtimePoolLimits` is the authority: when it injects
 * DB_SERVICE_POOL_MAX / DB_READ_POOL_MAX they are used exactly. Absent (no injected
 * limits — candidate-a/preview on the shared tier) the defaults service 1 / read 1 +
 * leader 1 = 3 apply, bounded by DB_SERVICE_ROLE_BUDGET (default 3, one spare under 4).
 * bug.5129: the trading hot-path pool joins the same budget, sized per
 * DEPLOY_ENVIRONMENT (`TRADING_POOL_BY_DEPLOY_ENV`) or by DB_TRADING_POOL_MAX.
 */
export function resolveServiceRoleBudgetFromEnv(): ServiceRoleBudget {
  const env = serverEnv();
  const trading = resolveTradingPoolRequest(env);
  return resolveServiceRoleBudget({
    requestedService: env.DB_SERVICE_POOL_MAX ?? SHARED_TIER_SERVICE_POOL_MAX,
    requestedRead: env.DB_READ_POOL_MAX ?? SHARED_TIER_READ_POOL_MAX,
    injected:
      env.DB_SERVICE_POOL_MAX !== undefined ||
      env.DB_READ_POOL_MAX !== undefined,
    leaderConnections: env.JOB_LEADER_ELECTION_ENABLED ? 1 : 0,
    podBudget: env.DB_SERVICE_ROLE_BUDGET + trading.podBudgetBonus,
    requestedTrading: trading.requestedTrading,
  });
}

/** Configuration receipt (not connection success): declared/requested vs effective pool max. */
export function logServicePoolConfigured(
  role: "service" | "service_read" | "service_trading",
  requestedMax: number,
  budget: ServiceRoleBudget,
  /** bug.5200: the service-read generation and its tagged application_name. */
  generation?: { generation: number; applicationName: string }
): void {
  // bug.5129: a DB_TRADING_POOL_MAX that does not fit the role is clamped, never
  // honored past the limit; that configuration error logs at warn.
  const logger = makeLogger({ nodeId: getNodeId() });
  const emit = budget.tradingClamped
    ? logger.warn.bind(logger)
    : logger.info.bind(logger);
  emit(
    {
      event: EVENT_NAMES.DB_POOL_CONFIGURED,
      role,
      pgRole: "service_poly",
      requestedMax,
      max:
        role === "service"
          ? budget.serviceMax
          : role === "service_read"
            ? budget.readMax
            : budget.tradingMax,
      tradingMax: budget.tradingMax,
      tradingClamped: budget.tradingClamped,
      leaderConnections: budget.leaderConnections,
      podTotal: budget.podTotal,
      podBudget: budget.podBudget,
      injected: budget.injected,
      clamped: budget.clamped,
      pid: process.pid,
      ...(generation
        ? {
            generation: generation.generation,
            applicationName: generation.applicationName,
          }
        : {}),
    },
    EVENT_NAMES.DB_POOL_CONFIGURED
  );
}

function createServiceDb(): Database {
  return processSingleton("db.service", () => {
    const env = serverEnv();
    // Pool budget: declared DB_SERVICE_POOL_MAX when injected, else default 1.
    // Backend math: packages/db-client/src/build-client.ts.
    const budget = resolveServiceRoleBudgetFromEnv();
    // bug.5226: once a minute, log which tables hold the service pool's connections.
    const utilization = createPoolUtilization({
      pool: "service",
      max: budget.serviceMax,
      log: makeLogger({ nodeId: getNodeId() }),
      // bug.5227: a frozen one-connection pool restarts the pod on preview only;
      // candidate-a, production and unset environments log the freeze and keep serving.
      exitOnFreeze: env.DEPLOY_ENVIRONMENT === "preview",
      buildSha: env.APP_BUILD_SHA,
    });
    // task.1791071193: the deep readiness probe reads the pool, not the database.
    registerServicePoolHealth(utilization.snapshot);
    const db = createServiceDbClient(
      env.DATABASE_SERVICE_URL,
      { max: budget.serviceMax },
      utilization.instrument
    );
    logServicePoolConfigured(
      "service",
      env.DB_SERVICE_POOL_MAX ?? SHARED_TIER_SERVICE_POOL_MAX,
      budget
    );
    return db;
  });
}

export const getServiceDb = createServiceDb;

