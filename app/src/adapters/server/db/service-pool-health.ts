// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/service-pool-health`
 * Purpose: Let the deep readiness probe read the service pool's state without a query (task.1791071193).
 * Scope: A process-wide slot holding the service pool tracker's `snapshot`. Does not create the pool,
 *   open a connection or import the service client.
 * Invariants: ONE_PER_PROCESS (bug.5066): the slot lives in `processSingleton`, because the probe and the
 *   service client can sit in different bundle graphs.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-service-pool-statements
 * @internal
 */

import { processSingleton } from "@/shared/util/process-singleton";

import type { PoolSnapshot } from "./pool-utilization";

interface Slot {
  snapshot: (() => PoolSnapshot) | null;
}

const slot = () =>
  processSingleton<Slot>("db.service.pool_health", () => ({ snapshot: null }));

export function registerServicePoolHealth(snapshot: () => PoolSnapshot): void {
  slot().snapshot = snapshot;
}

/** The service pool's state now, or null before the pool exists. */
export function getServicePoolHealth(): PoolSnapshot | null {
  return slot().snapshot?.() ?? null;
}
