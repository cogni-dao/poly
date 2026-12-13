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
import { sql } from "drizzle-orm";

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

/**
 * Refcounted keep-warm for one idle-closing pool (task.1791071082). While at
 * least one holder is active, `ping` runs every `intervalMs` so the pool's idle
 * timer never fires and no write pays a reconnect; the last release stops it.
 * A failed ping is reported and ignored: the next query reconnects as before.
 */
export function createPoolKeepWarm(deps: {
  readonly ping: () => Promise<unknown>;
  readonly intervalMs: number;
  readonly onChange?: (active: boolean) => void;
  readonly onPingError?: (error: unknown) => void;
  readonly setInterval?: typeof globalThis.setInterval;
  readonly clearInterval?: typeof globalThis.clearInterval;
}): { hold(): () => void; holders(): number } {
  const schedule = deps.setInterval ?? globalThis.setInterval;
  const cancel = deps.clearInterval ?? globalThis.clearInterval;
  let holders = 0;
  let timer: ReturnType<typeof globalThis.setInterval> | null = null;
  let inFlight = false;
  const tick = () => {
    // Never stack pings behind a busy connection; one is enough to stay warm.
    if (inFlight) return;
    inFlight = true;
    deps
      .ping()
      .catch((error: unknown) => deps.onPingError?.(error))
      .finally(() => {
        inFlight = false;
      });
  };
  return {
    hold() {
      holders += 1;
      if (holders === 1) {
        timer = schedule(tick, deps.intervalMs);
        (timer as { unref?: () => void }).unref?.();
        deps.onChange?.(true);
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holders -= 1;
        if (holders === 0 && timer !== null) {
          cancel(timer);
          timer = null;
          deps.onChange?.(false);
        }
      };
    },
    holders: () => holders,
  };
}

/**
 * KEEP_WARM_ONLY_WHILE_QUOTING (task.1791071082) — hold the app pool's one
 * connection open while a market-maker quote session runs. Only the job leader
 * runs quote sessions, and bug.5093's role budget already counts the leader's
 * app pool as one held connection (blue 1 + green's qualification client 1 =
 * the candidate/preview app role limit 2). A non-leader (green) never holds,
 * so its pool still hands its slot back after 2 s. Where the app pool does not
 * idle-close (production), holding is a no-op. Returns the release function.
 */
export function holdAppPoolWarm(): () => void {
  const idleTimeoutSeconds = appPoolIdleTimeoutSeconds(serverEnv());
  // No idle close (production), or a non-positive override: nothing to keep warm.
  if (idleTimeoutSeconds === undefined || !(idleTimeoutSeconds > 0))
    return () => {};
  const keeper = processSingleton("db.app.keep_warm", () => {
    const log = makeLogger({ nodeId: getNodeId() });
    let pingFailureLogged = false;
    return createPoolKeepWarm({
      ping: () => getAppDb().execute(sql`select 1`),
      // Half the idle timeout: one late timer tick still lands before it fires.
      intervalMs: Math.max(250, (idleTimeoutSeconds * 1000) / 2),
      onChange: (active) => {
        pingFailureLogged = false;
        log.info(
          {
            event: EVENT_NAMES.DB_POOL_KEEP_WARM,
            role: "app",
            active,
            idleTimeoutSeconds,
          },
          active
            ? "app pool kept warm while a quote session runs"
            : "app pool keep-warm released; idle close applies again",
        );
      },
      onPingError: (error) => {
        if (pingFailureLogged) return;
        pingFailureLogged = true;
        log.warn(
          {
            event: EVENT_NAMES.DB_POOL_KEEP_WARM,
            role: "app",
            phase: "ping_failed",
            errorCode: error instanceof Error ? error.name : "unknown",
          },
          "app pool keep-warm ping failed; the next query reconnects",
        );
      },
    });
  });
  return keeper.hold();
}
