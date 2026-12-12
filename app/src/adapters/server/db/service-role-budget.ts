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
 *     role total does not change). Not injected: it needs its own slot in `podBudget`.
 *     When it cannot fit, `tradingMax` is 0 and the hot path stays on the service pool.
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
    // pool is carved out of the declared service max, so the role total is unchanged.
    const tradingMax =
      requestedService - requestedTrading >= 1 ? requestedTrading : 0;
    return {
      serviceMax: requestedService - tradingMax,
      readMax: requestedRead,
      tradingMax,
      leaderConnections,
      podTotal: requestedTotal + leaderConnections,
      podBudget: requestedTotal + leaderConnections,
      injected: true,
      clamped: false,
    };
  }

  // Never below leader + 1 + 1: each pool needs a connection to function.
  const podBudget = Math.max(input.podBudget, leaderConnections + 2);
  // The trading pool takes its slot first, but only if the two shared pools still
  // keep one connection each; otherwise it is dropped (tradingMax 0).
  const tradingMax =
    podBudget - leaderConnections - requestedTrading >= 2 ? requestedTrading : 0;
  const available = podBudget - leaderConnections - tradingMax;

  if (requestedTotal <= available) {
    return {
      serviceMax: requestedService,
      readMax: requestedRead,
      tradingMax,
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
    leaderConnections,
    podTotal: serviceMax + readMax + tradingMax + leaderConnections,
    podBudget,
    injected: false,
    clamped: true,
  };
}

/**
 * bug.5129 — the trading hot-path pool, explicit per DEPLOY_ENVIRONMENT.
 *
 * - candidate-a / preview (shared tier, service role limit 4, no injected limits):
 *   one trading connection that takes the pod's spare slot (`addsToPodBudget`), so
 *   the pod holds service 1 + read 1 + leader 1 + trading 1 = 4 while it is open.
 *   Only the job leader places, and the pool is lazy, so standby pods never open it.
 * - production (injected `runtimePoolLimits`): one trading connection carved out of
 *   the declared service pool (4 → 3 shared + 1 trading); the role total is unchanged.
 * - any other environment (local, test, unset): no trading pool — identical behavior.
 *
 * `DB_TRADING_POOL_MAX` overrides the table on any lane; 0 turns the pool off.
 */
export const TRADING_POOL_BY_DEPLOY_ENV: Readonly<
  Record<string, { tradingMax: number; addsToPodBudget: boolean }>
> = {
  "candidate-a": { tradingMax: 1, addsToPodBudget: true },
  preview: { tradingMax: 1, addsToPodBudget: true },
  production: { tradingMax: 1, addsToPodBudget: false },
};

/** Requested trading-pool max and the pod-budget slot it brings (pure). */
export function resolveTradingPoolRequest(env: {
  DEPLOY_ENVIRONMENT?: string | undefined;
  DB_TRADING_POOL_MAX?: number | undefined;
}): { requestedTrading: number; podBudgetBonus: number } {
  const policy = TRADING_POOL_BY_DEPLOY_ENV[env.DEPLOY_ENVIRONMENT ?? ""];
  const requestedTrading = Math.max(
    0,
    Math.floor(env.DB_TRADING_POOL_MAX ?? policy?.tradingMax ?? 0)
  );
  return {
    requestedTrading,
    podBudgetBonus: policy?.addsToPodBudget ? requestedTrading : 0,
  };
}
