// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@adapters/server/db/drizzle.client`
 * Purpose: Lazy app-role database singleton (RLS enforced) for the Next.js web runtime.
 * Scope: Wraps createAppDbClient with env-derived connection string. Does not handle business logic, migrations, or service-role access.
 * Invariants: Single database connection instance; lazy initialization prevents build-time env access
 * Side-effects: IO (database connections) - only on first access
 * Notes: Service-role singleton (BYPASSRLS) lives in drizzle.service-client.ts, NOT here.
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/database-rls.md
 * @internal
 */

import { createAppDbClient, type Database } from "@cogni/db-client";

import { getNodeId } from "@/shared/config/repoSpec.server";
import { serverEnv } from "@/shared/env";
import { EVENT_NAMES, makeLogger } from "@/shared/observability";
import { processSingleton } from "@/shared/util/process-singleton";

export type { Database };

/**
 * bug.5093: the app role is CONNECTION LIMIT 2 on candidate-a/preview, so an idle pool there hands
 * its slot back after 2 s. Production keeps the db-client default (no reconnect churn).
 * DB_POOL_IDLE_TIMEOUT_SECONDS overrides both.
 */
const TIGHT_APP_ROLE_ENVS = new Set(["candidate-a", "preview"]);
const TIGHT_APP_POOL_IDLE_TIMEOUT_SECONDS = 2;

export function appPoolIdleTimeoutSeconds(env: {
  DB_POOL_IDLE_TIMEOUT_SECONDS?: number | undefined;
  DEPLOY_ENVIRONMENT?: string | undefined;
}): number | undefined {
  if (env.DB_POOL_IDLE_TIMEOUT_SECONDS !== undefined)
    return env.DB_POOL_IDLE_TIMEOUT_SECONDS;
  return TIGHT_APP_ROLE_ENVS.has(env.DEPLOY_ENVIRONMENT ?? "")
    ? TIGHT_APP_POOL_IDLE_TIMEOUT_SECONDS
    : undefined;
}

// Lazy database connection - only created when first accessed. ONE_PER_PROCESS
// (bug.5066): held in the process registry, not a module variable — Next evaluates
// this module once per bundle graph, and each copy would dial its own pool.
function createDb(): Database {
  return processSingleton("db.app", () => {
    const env = serverEnv();
    // Pool budget: DB_POOL_MAX (default 1; explicit overrides are preserved). Backend math: packages/db-client/src/build-client.ts.
    // The app role is CONNECTION LIMIT 2 on candidate-a/preview (bug.5093): blue's pool
    // plus green's one qualification backend fill it, so an idle pool must hand its slot back fast.
    const idleTimeoutSeconds = appPoolIdleTimeoutSeconds(env);
    const db = createAppDbClient(env.DATABASE_URL, {
      max: env.DB_POOL_MAX,
      ...(idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds }),
    });
    // Construction is not a request; this is configuration, not connection success.
    makeLogger({ nodeId: getNodeId() }).info(
      {
        event: EVENT_NAMES.DB_POOL_CONFIGURED,
        role: "app",
        requestedMax: env.DB_POOL_MAX,
        max: env.DB_POOL_MAX,
        pid: process.pid,
      },
      EVENT_NAMES.DB_POOL_CONFIGURED
    );
    return db;
  });
}

// Export lazy database getter to avoid top-level runtime env access
export const getAppDb = createDb;
