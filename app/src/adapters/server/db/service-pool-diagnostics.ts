// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/db/service-pool-diagnostics`
 * Purpose: Let the service-read watchdog read `pg_stat_activity` without queueing a unit on
 *   the service pool it is diagnosing (task.1791071195, step 1b).
 * Scope: A process-wide slot holding the job-leader-lock session's backend inspector. Does not
 *   create the session, open a connection or import the service client.
 * Invariants:
 *   - ONE_PER_PROCESS (bug.5066): the slot lives in `processSingleton`; the watchdog and the
 *     leader-lock client can sit in different bundle graphs.
 *   - NO_USABLE_SESSION_SKIPS: with no registered inspector, or one that cannot answer, the
 *     inspect read throws a named error; the watchdog logs it as `inspect_error`. It never
 *     falls back to the service pool.
 *   - Diagnostics only: no gate, cap or refusal; terminate stays on the service pool.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-service-pool-callers
 * @internal
 */

import { processSingleton } from "@/shared/util/process-singleton";

/** Backends of one tagged generation, read on the leader-lock session; undefined = cannot answer. */
export type BackendInspector = (
  applicationName: string,
) => Promise<Array<Record<string, unknown>> | undefined>;

interface Slot {
  inspector: BackendInspector | null;
}

const slot = () =>
  processSingleton<Slot>("db.service.backend_inspector", () => ({
    inspector: null,
  }));

/** Register the session's inspector; the returned function unregisters it only if still current. */
export function registerBackendInspector(
  inspector: BackendInspector,
): () => void {
  slot().inspector = inspector;
  return () => {
    const s = slot();
    if (s.inspector === inspector) s.inspector = null;
  };
}

/** `pg_stat_activity` rows for `applicationName` from the leader-lock connection, never the service pool. */
export async function inspectViaLeaderSession(
  applicationName: string,
): Promise<Array<Record<string, unknown>>> {
  const inspector = slot().inspector;
  if (!inspector) throw new Error("inspect_no_leader_session");
  const rows = await inspector(applicationName);
  if (!rows) throw new Error("inspect_leader_session_unavailable");
  return rows;
}
