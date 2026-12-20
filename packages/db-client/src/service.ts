// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@cogni/db-client/service`
 * Purpose: Service-role DB client factories (BYPASSRLS) — job/writer pool + read pool.
 * Scope: Exports createServiceDbClient, createServiceReadDbClient and createServiceTradingDbClient (bug.5129). Does not export SYSTEM_ACTOR (now in @cogni/ids/system).
 * Invariants:
 * - MUST NOT be imported from Next.js web runtime code (enforced by dependency-cruiser)
 * - Only the drizzle.service-*-client.ts singletons and services/ may import this
 * - Read pool shares app_service credentials but has its own connection budget
 *   and application_name so jobs cannot starve dashboard/research reads (task.5014)
 * Side-effects: IO (database connections)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/database-rls.md
 * @public
 */

import {
  type BuildClientOptions,
  buildClient,
  type InstrumentClient,
} from "./build-client";

export type { BuildClientOptions, InstrumentClient };

/** Base `application_name` of the service-read pool; each client generation appends `:<boot>:<generation>` (bug.5200). */
export const SERVICE_READ_APPLICATION_NAME = "cogni_service_read";

/** Options of one service-read client generation (bug.5200). */
export interface ServiceReadClientOptions extends BuildClientOptions {
  /** Tagged `application_name`, e.g. `cogni_service_read:<boot>:<generation>`. Must start with {@link SERVICE_READ_APPLICATION_NAME}. */
  applicationName?: string;
  /** Observes every query this generation issues (the read watchdog). */
  instrument?: InstrumentClient;
}

/**
 * Fallback `max` for the service (jobs/writers) pool for DIRECT callers (tests, scripts) that
 * pass no `max`. The app runtime always injects `max` (app/src/adapters/server/db/
 * drizzle.service-client.ts), where the operator catalog `runtimePoolLimits` is the authority
 * and the shared-tier default is service 1 + read 1 + leader 1 = 3 (bug.5064).
 */
export const DEFAULT_SERVICE_POOL_MAX = 4;

/** Fallback `max` for the service READ pool for direct callers; the app runtime injects `max`. */
export const DEFAULT_READ_POOL_MAX = 2;

/**
 * Creates a Drizzle database client for the `app_service` role (BYPASSRLS).
 * Use this for scheduler workers, internal services, background jobs, writers,
 * and auth bootstrap only.
 * Must NOT be used in the Next.js web runtime (enforced by dependency-cruiser).
 *
 * @param options - Pool tuning; `max` is env-derived at the app layer
 *   (`DB_SERVICE_POOL_MAX` when injected, else the shared-tier default 1). See build-client.ts header for backend math.
 */
export function createServiceDbClient(
  connectionString: string,
  options: BuildClientOptions = {},
  /** bug.5226: the app observes where the pool's connections go. */
  instrument?: InstrumentClient
) {
  return buildClient(
    connectionString,
    "cogni_service",
    { max: options.max ?? DEFAULT_SERVICE_POOL_MAX },
    instrument
  );
}

/**
 * Creates a Drizzle database client for READ-path service queries
 * (`app_service` role, BYPASSRLS — same credentials as createServiceDbClient,
 * separate pool). Dashboard/research read routes use this pool so background
 * jobs on the main service pool cannot starve them (task.5014). The app builds
 * one client per generation behind a stable read handle; each generation's
 * `application_name` is `cogni_service_read:<boot>:<generation>` (bug.5200), so
 * match it by prefix. Role/RLS
 * changes for the read path are explicitly out of scope here.
 *
 * @param options - Pool tuning; `max` is env-derived at the app layer
 *   (`DB_READ_POOL_MAX` when injected, else the shared-tier default 1). See build-client.ts header for backend math.
 */
export function createServiceReadDbClient(
  connectionString: string,
  options: ServiceReadClientOptions = {}
) {
  const applicationName =
    options.applicationName ?? SERVICE_READ_APPLICATION_NAME;
  if (!applicationName.startsWith(SERVICE_READ_APPLICATION_NAME)) {
    throw new Error("service_read_application_name_prefix");
  }
  // Postgres truncates application_name past 63 bytes; a truncated tag could
  // collide with another generation's, so refuse it.
  if (Buffer.byteLength(applicationName, "utf8") > 63) {
    throw new Error("service_read_application_name_too_long");
  }
  return buildClient(
    connectionString,
    applicationName,
    {
      max: options.max ?? DEFAULT_READ_POOL_MAX,
      ...(options.sessionStatementTimeoutMs !== undefined
        ? { sessionStatementTimeoutMs: options.sessionStatementTimeoutMs }
        : {}),
    },
    options.instrument
  );
}

/**
 * Creates the order-placement hot-path pool (bug.5129): `app_service` role, its own
 * small budget and application_name `cogni_service_trading`, so placement statements
 * never queue behind jobs on the service pool. Carries a short `statement_timeout`
 * (also lock and idle-in-transaction timeouts) so one stuck statement cannot hold
 * the pool's only connection.
 *
 * @param options - `max` and `statementTimeoutMs` are injected by the app layer.
 */
export function createServiceTradingDbClient(
  connectionString: string,
  options: BuildClientOptions = {}
) {
  return buildClient(connectionString, "cogni_service_trading", {
    max: options.max ?? 1,
    ...(options.idleTimeoutSeconds !== undefined
      ? { idleTimeoutSeconds: options.idleTimeoutSeconds }
      : {}),
    ...(options.statementTimeoutMs !== undefined
      ? { statementTimeoutMs: options.statementTimeoutMs }
      : {}),
  });
}
