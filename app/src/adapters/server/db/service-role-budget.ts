// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/service-role-budget`
 * Purpose: Pure per-pod connection budget for the service_poly role (bug.5064).
 * Scope: Decides the effective service-pool and read-pool `max`. No IO, no env access,
 *   no logging.
 * Invariants:
 *   - CATALOG_IS_AUTHORITY: when the operator injects `runtimePoolLimits`
 *     (hub: database-state-cell-lifecycle), the declared service/read maxes are used
 *     EXACTLY; the pod holds declared service + read + leader and is never re-clamped
 *     below them. Role caps are provisioned by the operator to leave one spare.
 *   - DEFAULTS_FIT_SHARED_TIER: with no injected limits, service + read + leader <=
 *     `podBudget` (default 3 = 1 + 1 + 1), one spare under the shared-tier role (4).
 *   - Each pool keeps at least 1 connection (max < 1 is never produced); the leader
 *     connection is never clamped.
 *   - Pure: same inputs → same outputs (unit-tested without a database).
 *   - Blue/green (two replicas) overlap is an OPERATOR budget gap (operator bug.5645),
 *     not something a node can size away.
 *   - TRADING_POOL_FITS_THE_ROLE (bug.5129): the trading hot-path pool is counted in
 *     the same per-pod total. Injected: carved out of the declared service max (the
 *     role total does not change). Not injected: it needs its own slot in `podBudget`,
 *     and a larger request is clamped (`tradingClamped`) so no shared pool drops
 *     below 1. At 0 the hot path stays on the service pool.
 *   - `requestedTrading` absent or 0 → every other output is identical to before.
 * Side-effects: none
 * Links: packages/db-client/src/build-client.ts (backend math), work/items/bug.5064
 * @internal
 */

export interface ServiceRoleBudgetInput {
  /** Requested service-pool max: the declared value when injected, else the default. */
  requestedService: number;
  /** Requested service-read-pool max: the declared value when injected, else the default. */
  requestedRead: number;
  /** True when the operator injected DB_SERVICE_POOL_MAX and/or DB_READ_POOL_MAX. */
  injected: boolean;
  /** 1 when the job-leader elector holds a dedicated connection, else 0. */
  leaderConnections: 0 | 1;
  /** Per-pod ceiling on service_poly backends for the NON-injected case (DB_SERVICE_ROLE_BUDGET). */
  podBudget: number;
  /** bug.5129 — requested trading hot-path pool max; absent or 0 means no dedicated pool. */
  requestedTrading?: number;
}

export interface ServiceRoleBudget {
  serviceMax: number;
  readMax: number;
  /** bug.5129 — dedicated trading hot-path pool max; 0 = the hot path uses the service pool. */
  tradingMax: number;
  /** bug.5129 — true when the requested trading max did not fit the role and was reduced. */
  tradingClamped: boolean;
  leaderConnections: 0 | 1;
  /** serviceMax + readMax + tradingMax + leaderConnections — the per-pod worst case on service_poly. */
  podTotal: number;
  /** The ceiling applied: declared service + read + leader when injected, else podBudget. */
  podBudget: number;
  /** True when the operator declared the limits (used exactly). */
  injected: boolean;
  /** True when the requested maxes exceeded the budget and were reduced. */
  clamped: boolean;
}

export function resolveServiceRoleBudget(
  input: ServiceRoleBudgetInput
): ServiceRoleBudget {
  const { leaderConnections, injected } = input;
  const requestedService = Math.max(1, Math.floor(input.requestedService));
  const requestedRead = Math.max(1, Math.floor(input.requestedRead));
  const requestedTrading = Math.max(0, Math.floor(input.requestedTrading ?? 0));
  const requestedTotal = requestedService + requestedRead;

  if (injected) {
    // The catalog is the authority: honor the declared values exactly. A trading
    // pool is carved out of the declared service max (service keeps >= 1), so the
    // role total never changes.
    const tradingMax = Math.min(requestedTrading, requestedService - 1);
    return {
      serviceMax: requestedService - tradingMax,
      readMax: requestedRead,
      tradingMax,
      tradingClamped: tradingMax < requestedTrading,
      leaderConnections,
      podTotal: requestedTotal + leaderConnections,
      podBudget: requestedTotal + leaderConnections,
      injected: true,
      clamped: false,
    };
  }

  // Never below leader + 1 + 1: each pool needs a connection to function.
  const podBudget = Math.max(input.podBudget, leaderConnections + 2);
  // The trading pool gets what is left after the leader and one connection for each
  // shared pool; a larger request is clamped (never starves a shared pool).
  const tradingMax = Math.max(
    0,
    Math.min(requestedTrading, podBudget - leaderConnections - 2)
  );
  const available = podBudget - leaderConnections - tradingMax;

  if (requestedTotal <= available) {
    return {
      serviceMax: requestedService,
      readMax: requestedRead,
      tradingMax,
      tradingClamped: tradingMax < requestedTrading,
      leaderConnections,
      podTotal: requestedTotal + tradingMax + leaderConnections,
      podBudget,
      injected: false,
      clamped: false,
    };
  }

  // Share `available` in proportion to the request, each pool keeping >= 1.
  const readMax = Math.min(
    available - 1,
    Math.max(1, Math.round((available * requestedRead) / requestedTotal))
  );
  const serviceMax = available - readMax;
  return {
    serviceMax,
    readMax,
    tradingMax,
    tradingClamped: tradingMax < requestedTrading,
    leaderConnections,
    podTotal: serviceMax + readMax + tradingMax + leaderConnections,
    podBudget,
    injected: false,
    clamped: true,
  };
}

/** Shared-tier (`shared-default-v1`) service role connection limit on candidate-a/preview. */
export const SHARED_TIER_SERVICE_ROLE_LIMIT = 4;

/**
 * bug.5129 — the trading hot-path pool, explicit per DEPLOY_ENVIRONMENT.
 *
 * - candidate-a / preview (shared tier, service role limit 4, no injected limits):
 *   with DB_TRADING_POOL_MAX unset the pool is ON at 1 connection. It takes the
 *   pod's former spare slot, so one pod holds service 1 + read 1 + leader 1 +
 *   trading 1 = 4 of 4 while the trading connection is open (lazy; idle 20 s).
 * - production: 2 (story.5039, the maker on production; task.1791071294). Production
 *   injects `runtimePoolLimits` (service 4 + read 2 + leader 1 = 7 of 8), so the
 *   trading connections are carved out of the declared service pool (service 2 +
 *   trading 2), never added: the pod still holds 7. Set DB_TRADING_POOL_MAX=1 and
 *   redeploy to revert to service 3 + trading 1.
 * - any other environment (local, test, unset): 0 — no pool, today's behavior.
 *
 * DB_TRADING_POOL_MAX overrides the table on any lane; 0 turns the pool off. The
 * override can never push a non-injected pod past SHARED_TIER_SERVICE_ROLE_LIMIT,
 * and an injected pod only carves from its declared service pool.
 */
export const TRADING_POOL_BY_DEPLOY_ENV: Readonly<Record<string, number>> = {
  "candidate-a": 1,
  preview: 1,
  production: 2,
};

/**
 * Requested trading-pool max and the pod-budget slot it may add (pure). The slot is
 * clamped so `podBudget + slot` never exceeds the shared-tier role limit.
 */
export function resolveTradingPoolRequest(env: {
  DEPLOY_ENVIRONMENT?: string | undefined;
  DB_TRADING_POOL_MAX?: number | undefined;
  DB_SERVICE_ROLE_BUDGET: number;
}): { requestedTrading: number; podBudgetBonus: number } {
  const tableMax = TRADING_POOL_BY_DEPLOY_ENV[env.DEPLOY_ENVIRONMENT ?? ""] ?? 0;
  const requestedTrading = Math.max(
    0,
    Math.floor(env.DB_TRADING_POOL_MAX ?? tableMax)
  );
  const roomUnderRole = Math.max(
    0,
    SHARED_TIER_SERVICE_ROLE_LIMIT - env.DB_SERVICE_ROLE_BUDGET
  );
  return {
    requestedTrading,
    podBudgetBonus: Math.min(requestedTrading, roomUnderRole),
  };
}
