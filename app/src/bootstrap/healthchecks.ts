// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@bootstrap/healthchecks`
 * Purpose: Startup healthchecks that fail fast if required infrastructure is missing.
 * Scope: Verifies system tenant billing account exists at startup. Does not perform ongoing health monitoring.
 * Invariants: SYSTEM_TENANT_STARTUP_CHECK — app must not start without system tenant billing account.
 * Side-effects: IO (database query via ServiceAccountService port)
 * Links: https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/system-tenant.md
 * @public
 */

import { COGNI_SYSTEM_BILLING_ACCOUNT_ID } from "@cogni/node-shared";
import type { PoolSnapshot } from "@/adapters/server/db/pool-utilization";
import { getServicePoolHealth } from "@/adapters/server/db/service-pool-health";
import type { ServiceAccountService } from "@/ports";

/**
 * Verify the system tenant billing account exists.
 * Per SYSTEM_TENANT_STARTUP_CHECK: fail fast with clear error if missing.
 */
export async function verifySystemTenant(
  serviceAccountService: ServiceAccountService
): Promise<void> {
  const account = await serviceAccountService.getBillingAccountById(
    COGNI_SYSTEM_BILLING_ACCOUNT_ID
  );
  if (!account) {
    throw new Error(
      "FATAL: cogni_system billing account missing. Run migrations."
    );
  }
}

/** The probe asks the database for at most this long before it reads the pool. */
export const SERVICE_PROBE_QUERY_MS = 2_500;
/** A unit that finished without error this recently proves the database answers. */
export const SERVICE_PROBE_SUCCESS_FRESH_MS = 30_000;
/** A unit pending longer than this is a saturated pool (logged, never a failure). */
export const SERVICE_PROBE_SATURATED_WAIT_MS = 3_000;

/** One saturation episode: logged once, ended by any probe that sees the pool unsaturated. */
export interface SaturationEpisode {
  active: boolean;
}

export interface ServicePoolProbeDeps {
  /** One real query on the service pool. */
  query(): Promise<void>;
  snapshot(): PoolSnapshot | null;
  /** True only on a one-connection shared-tier environment (preview, candidate-a). */
  guarded: boolean;
  /** Fires once per saturation episode. */
  onSaturated(snapshot: PoolSnapshot): void;
  queryMs?: number;
}

/**
 * Postgres verdict for the deep probe (task.1791071193, poly-service-pool-statements).
 * On a one-connection pool a saturated queue reads as down when the probe queues behind it.
 * The probe then reads the pool: ok when a unit finished without error in the last 30 s.
 * A rejecting query is failed and never consults the pool. Other pools keep the query.
 */
export function createServicePoolProbe(
  deps: ServicePoolProbeDeps,
  episode: SaturationEpisode = { active: false }
) {
  const fresh = (snap: PoolSnapshot) =>
    snap.last_success_age_ms !== null &&
    snap.last_success_age_ms < SERVICE_PROBE_SUCCESS_FRESH_MS;
  const note = (snap: PoolSnapshot) => {
    if (snap.oldest_pending_ms > SERVICE_PROBE_SATURATED_WAIT_MS) {
      if (!episode.active) {
        episode.active = true;
        deps.onSaturated(snap);
      }
    } else {
      episode.active = false;
    }
  };
  return async function probe(): Promise<void> {
    const before = deps.guarded ? deps.snapshot() : null;
    if (before?.max !== 1) return deps.query();
    // Units are pending and the database answered recently: do not add a unit to a full queue.
    if (before.pending > 0 && fresh(before)) {
      note(before);
      return;
    }
    const query = deps.query();
    // The abandoned query may still reject after the timer wins; it must not surface.
    query.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(
        () => resolve("timeout"),
        deps.queryMs ?? SERVICE_PROBE_QUERY_MS
      );
    });
    try {
      const winner = await Promise.race([query.then(() => "done" as const), timedOut]);
      if (winner === "done") {
        // The database answered inside the budget: the pool is not saturated.
        episode.active = false;
        return;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    const after = deps.snapshot();
    if (after && fresh(after)) {
      note(after);
      return;
    }
    throw new Error("postgres service pool made no progress in 30 s");
  };
}

/** The deep probe's postgres check for this process (shared saturation-episode state). */
const servicePoolEpisode: SaturationEpisode = { active: false };

export function verifyServiceDatabase(
  serviceAccountService: ServiceAccountService,
  options: {
    deployEnvironment: string | undefined;
    onSaturated(snapshot: PoolSnapshot): void;
  }
): Promise<void> {
  // Built per call so the saturation log carries this request's context; only the episode persists.
  return createServicePoolProbe(
    {
      query: () => verifySystemTenant(serviceAccountService),
      snapshot: getServicePoolHealth,
      guarded:
        options.deployEnvironment === "preview" ||
        options.deployEnvironment === "candidate-a",
      onSaturated: options.onSaturated,
    },
    servicePoolEpisode
  )();
}
