// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/db/service-pool-diagnostics`
 * Purpose: task.1791071195 step 1b — the stalled-generation inspect read goes through the leader-lock session's inspector, never the service pool.
 * Scope: Pure unit test over the process-wide slot; no database.
 * Links: app/src/adapters/server/db/service-pool-diagnostics.ts
 * @internal
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  inspectViaLeaderSession,
  registerBackendInspector,
} from "@/adapters/server/db/service-pool-diagnostics";

describe("service-read inspect via the leader-lock session (task.1791071195)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  it("skips with a named error when no session is registered", async () => {
    await expect(inspectViaLeaderSession("tag")).rejects.toThrow(
      "inspect_no_leader_session",
    );
  });

  it("returns the registered inspector's rows for the tag", async () => {
    cleanups.push(
      registerBackendInspector(async (tag) => [{ pid: 7, application_name: tag }]),
    );
    expect(await inspectViaLeaderSession("tag-a")).toEqual([
      { pid: 7, application_name: "tag-a" },
    ]);
  });

  it("an inspector that cannot answer skips with a named error, no fallback", async () => {
    cleanups.push(registerBackendInspector(async () => undefined));
    await expect(inspectViaLeaderSession("tag")).rejects.toThrow(
      "inspect_leader_session_unavailable",
    );
  });

  it("an old session's unregister never removes a newer session's inspector", async () => {
    const unregisterOld = registerBackendInspector(async () => [{ pid: 1 }]);
    cleanups.push(registerBackendInspector(async () => [{ pid: 2 }]));
    unregisterOld();
    expect(await inspectViaLeaderSession("tag")).toEqual([{ pid: 2 }]);
  });

  it("unregistering the current inspector skips again", async () => {
    const unregister = registerBackendInspector(async () => [{ pid: 3 }]);
    unregister();
    await expect(inspectViaLeaderSession("tag")).rejects.toThrow(
      "inspect_no_leader_session",
    );
  });
});
