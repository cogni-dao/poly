// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/db/drizzle.service-read-client`
 * Purpose: Lazy service-role READ database singleton (BYPASSRLS, separate pool).
 * Scope: Wraps createServiceReadDbClient with env-derived connection string. Read-path
 * dashboard/research queries only — no writes, no background jobs.
 * Invariants:
 * - Same app_service credentials as drizzle.service-client.ts but its OWN connection
 *   budget (DB_READ_POOL_MAX when injected, default 1) and application_name prefix
 *   (cogni_service_read:<boot>:<generation>), so background jobs on the main service pool
 *   cannot starve dashboard reads (task.5014)
 * - STABLE_READ_HANDLE (bug.5200): getServiceReadDb() returns ONE handle per process. A
 *   watchdog recycles the client generation underneath it when reads stall; the old
 *   generation's backends are terminated from the service pool before the swap.
 * - MUST NOT be imported from general src/ code — reach it via
 *   resolveServiceReadDb() in bootstrap/container.ts
 * Side-effects: IO (database connections) - only on first access
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/database-rls.md, packages/db-client/src/build-client.ts (backend math)
 * @internal
 */

import { randomBytes } from "node:crypto";

import type { Database } from "@cogni/db-client";
import { createServiceReadDbClient } from "@cogni/db-client/service";

import { getNodeId } from "@/shared/config/repoSpec.server";
import { serverEnv } from "@/shared/env";
import { makeLogger } from "@/shared/observability";
import { processSingleton } from "@/shared/util/process-singleton";

import {
  getServiceDb,
  logServicePoolConfigured,
  SHARED_TIER_READ_POOL_MAX,
  resolveServiceRoleBudgetFromEnv,
} from "./drizzle.service-client";
import {
  createServiceReadHandle,
  readRoleStatementTimeoutMs,
  type ServiceReadHandle,
  terminateServiceReadGeneration,
} from "./service-read-handle";
import { inspectViaLeaderSession } from "./service-pool-diagnostics";

/** Boot id for generation tags: 8 base36 time chars + 6 hex random, unique per process. */
function newBootId(): string {
  return `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

/**
 * Lazy service-role READ handle (BYPASSRLS) for dashboard/research read routes and maker
 * reads. ONE_PER_PROCESS (bug.5066): held in the process registry, not a module variable.
 */
export function getServiceReadHandle(): ServiceReadHandle {
  return processSingleton("db.service-read", () => {
    const env = serverEnv();
    // Pool budget: declared DB_READ_POOL_MAX when injected, else default 1 (bug.5064).
    // Backend math: packages/db-client/src/build-client.ts.
    const budget = resolveServiceRoleBudgetFromEnv();
    const logger = makeLogger({ nodeId: getNodeId() });
    return createServiceReadHandle({
      bootId: newBootId(),
      connect: (applicationName, instrument, settings) =>
        createServiceReadDbClient(env.DATABASE_SERVICE_URL, {
          max: budget.readMax,
          applicationName,
          instrument,
          ...(settings.statementTimeoutMs !== undefined
            ? { sessionStatementTimeoutMs: settings.statementTimeoutMs }
            : {}),
        }),
      // Same role on the service pool: its session default IS the role default.
      resolveRoleStatementTimeoutMs: () =>
        readRoleStatementTimeoutMs(getServiceDb()),
      onGeneration: (generation, applicationName) =>
        logServicePoolConfigured(
          "service_read",
          env.DB_READ_POOL_MAX ?? SHARED_TIER_READ_POOL_MAX,
          budget,
          { generation, applicationName }
        ),
      // task.1791071195 step 1b: the stalled generation's pg_stat_activity read goes over the
      // job-leader-lock connection, never the service pool this watchdog is diagnosing.
      inspectGeneration: (applicationName) =>
        inspectViaLeaderSession(applicationName),
      terminateGeneration: (applicationName) =>
        terminateServiceReadGeneration(getServiceDb(), applicationName),
      log: {
        info: (fields, message) => logger.info(fields, message),
        warn: (fields, message) => logger.warn(fields, message),
      },
    });
  });
}

/** The stable service-read handle's drizzle surface; keep it, never cache `$client` internals. */
export function getServiceReadDb(): Database {
  return getServiceReadHandle().db;
}
