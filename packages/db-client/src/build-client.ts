// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/db-client/build-client`
 * Purpose: Shared Drizzle client constructor used by both app and service factories.
 * Scope: Internal — not exported from any package entrypoint. Does not handle env resolution.
 * Invariants:
 *   - Connection string injected, never from process.env
 *   - Pool size injected via options (env-derived at the app layer), defaults documented below
 *   - Database type preserves drizzle's `$client` accessor for pool control (e.g. `reserve()`)
 * Side-effects: IO (database connections)
 * Notes — backend math (task.5014, bug.5045):
 *   Each app pod holds THREE postgres-js pools, each with its own `max`:
 *     1. app pool        (app_user, RLS)          — `DB_POOL_MAX`,         default 1, application_name `cogni_template_app`
 *     2. service pool    (app_service, BYPASSRLS) — `DB_SERVICE_POOL_MAX`, shared-tier default 1, application_name `cogni_service` (background jobs + writers)
 *     3. service-read pool (app_service, BYPASSRLS) — `DB_READ_POOL_MAX`,  shared-tier default 1,  application_name prefix `cogni_service_read:` + `<boot>:<generation>` (dashboard/research reads; recycled by the app watchdog, bug.5200)
 *   Release qualification may own ONE transient app-role backend per process,
 *   closed on its action deadline/finally. With the default app pool of 1,
 *   the app role is CONNECTION LIMIT 2 on candidate-a/preview (operator profile
 *   dedicated-high-throughput-v1), so blue's pool (1) + green's qualification
 *   backend (1) leave no slack: the app pool therefore idles out after seconds
 *   (bug.5093). It never closes shared pools.
 *   Plus ONE dedicated leader-election connection (task.5016) outside these
 *   pools: a `max: 1` postgres-js client pinned via `reserve()` holding the
 *   session-level job-runner advisory lock, application_name
 *   `cogni_job_leader` (see app/src/adapters/server/db/job-leader-lock.client.ts;
 *   absent when JOB_LEADER_ELECTION_ENABLED=false).
 *   The real budget is per Postgres ROLE: the app pool is role app_poly; the
 *   service pool + read pool + leader all share role service_poly. The operator
 *   catalog `database.<env>.runtimePoolLimits {app, service, read}` is the
 *   authority (hub: database-state-cell-lifecycle): when injected, the declared
 *   service/read maxes are used exactly and the operator provisions role caps that
 *   leave one connection spare. With NO injected limits (candidate-a/preview on
 *   the shared tier, `shared-default-v1`: service role 4) the defaults are
 *   service 1 + read 1 + leader 1 = 3 (DB_SERVICE_ROLE_BUDGET default 3). bug.5129 adds
 *   a 4th service_poly pool, `cogni_service_trading` (order-placement hot path), sized
 *   per DEPLOY_ENVIRONMENT in app/src/adapters/server/db/service-role-budget.ts:
 *   candidate-a/preview 1 (the former spare, so 4 of 4), every other lane 0.
 *   The former 4 + 2 + 1 = 7 defaults caused SQLSTATE 53300 (bug.5064); service
 *   10 + read 5 did earlier (bug.5045). Do NOT restore them. Blue/green overlap
 *   (two replicas) is an operator budget gap (operator bug.5645), not node-fixable.
 *   Tune via the env vars in `app/src/shared/env/server-env.ts` — this package
 *   never reads process.env.
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/database-rls.md
 * @internal
 */

import * as fullSchema from "@cogni/db-schema";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

/**
 * Fallback pool size for the app (app_poly, RLS) pool when no env-derived override
 * is injected. 1 mirrors the applied `DB_POOL_MAX` default and keeps app_poly far
 * under its role ceiling (bug.5045). Runtime callers inject the env-derived `max`;
 * this constant only guards direct/test callers. Service pools size themselves via
 * DEFAULT_SERVICE_POOL_MAX / DEFAULT_READ_POOL_MAX (see ./service).
 */
export const DEFAULT_POOL_MAX = 1;

/** Pool-tuning options injected by callers (env-derived at the app layer). */
export interface BuildClientOptions {
  /** Max connections for this pool (postgres-js `max`). Defaults to {@link DEFAULT_POOL_MAX}. */
  max?: number;
  /**
   * Seconds an idle backend is kept before postgres-js closes it (default 20). A short
   * value returns the role slot soon after a burst, so a role with one spare slot (app
   * role limit 2 on candidate-a/preview, bug.5093) is not held by an idle pool.
   */
  idleTimeoutSeconds?: number;
  /** Optional native limits for an action-owned client; existing pools keep defaults. */
  connectTimeoutSeconds?: number;
  statementTimeoutMs?: number;
  /**
   * Connection `statement_timeout` only (no lock or idle-in-transaction timeouts). The
   * service-read pool sets min(10 s, role default) here (bug.5200).
   */
  sessionStatementTimeoutMs?: number;
}

/**
 * Wraps the raw postgres.js client before drizzle binds to it, so a caller can observe
 * every query it issues (the service-read watchdog, bug.5200). Must return a client
 * that behaves exactly like the one it was given.
 */
export type InstrumentClient = (client: postgres.Sql) => postgres.Sql;

export function buildClient(
  connectionString: string,
  applicationName: string,
  options: BuildClientOptions = {},
  instrument?: InstrumentClient
) {
  const raw = postgres(connectionString, {
    max: options.max ?? DEFAULT_POOL_MAX,
    idle_timeout: options.idleTimeoutSeconds ?? 20,
    connect_timeout: options.connectTimeoutSeconds ?? 10,
    connection: {
      application_name: applicationName,
      ...(options.statementTimeoutMs !== undefined ? {
        statement_timeout: options.statementTimeoutMs,
        lock_timeout: options.statementTimeoutMs,
        idle_in_transaction_session_timeout: options.statementTimeoutMs,
      } : {}),
      ...(options.statementTimeoutMs === undefined &&
      options.sessionStatementTimeoutMs !== undefined
        ? { statement_timeout: options.sessionStatementTimeoutMs }
        : {}),
    },
  });
  const client = instrument ? instrument(raw) : raw;

  return drizzle(client, { schema: fullSchema });
}

/** Drizzle client including the postgres.js `$client` accessor for pool control. */
export type Database = ReturnType<typeof buildClient>;
