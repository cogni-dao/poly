// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/postgres-work-item-leases.int.test`
 * Purpose: Prove migration 0110 `work_item_leases` serves the published lease adapter on the service role, and that a
 *   heartbeat or release with a missing or stale token is refused without changing the lease (task.1791071023).
 * Scope: Real Postgres through the service role (BYPASSRLS), the same pool `container.ts` passes. No Doltgres, no HTTP.
 * Invariants:
 *   - ONE_LEASE_AUTHORITY: claim → heartbeat → release succeed for the owner and its token.
 *   - TOKEN_OR_NOTHING: the wire contracts refuse a missing token; a missing, random or stale token, or a different
 *     principal, is refused by the adapter and leaves the stored row byte-identical.
 * Side-effects: IO (testcontainers Postgres)
 * Links: migrations/0110_work_item_leases.sql, node-template app/tests/component/db/postgres-work-item-leases.int.test.ts
 * @internal
 */

import { randomUUID } from "node:crypto";
import {
  workItemsHeartbeatOperation,
  workItemsReleaseOperation,
} from "@cogni/node-contracts";
import { toWorkItemId } from "@cogni/work-items";
import { PostgresWorkItemLeaseAdapter } from "@cogni/work-items/adapters/postgres";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const principalId = "lease-component";

describe("PostgreSQL work-item leases (task.1791071023)", () => {
  let sql: Sql;
  let adapter: PostgresWorkItemLeaseAdapter;
  const row = async (id: string) =>
    sql.unsafe("SELECT * FROM work_item_leases WHERE work_item_id = $1", [id]);

  beforeAll(() => {
    if (!process.env.DATABASE_SERVICE_URL) throw new Error("component PostgreSQL required");
    sql = postgres(process.env.DATABASE_SERVICE_URL, { max: 4 });
    adapter = new PostgresWorkItemLeaseAdapter(sql);
  });
  afterAll(async () => {
    await sql?.unsafe("DELETE FROM work_item_leases WHERE principal_id = $1", [principalId]);
    await sql?.end({ timeout: 1 });
  });

  it("claims, heartbeats and releases with the owner's token, and refuses missing or stale tokens without mutation", async () => {
    const id = toWorkItemId(`task.${randomUUID()}`);
    const claim = await adapter.claim({ id, principalId, runId: "run-a", command: "/implement" });
    expect(claim).toMatchObject({ id, runId: "run-a", lastCommand: "/implement", active: true });
    const owner = { id, principalId, runId: "run-a", leaseToken: claim.leaseToken };

    await expect(adapter.heartbeat({ ...owner, command: "/verify" })).resolves.toMatchObject({
      active: true,
      lastCommand: "/verify",
    });

    // A missing token never reaches the adapter: the wire contracts refuse it (HTTP 400).
    expect(workItemsHeartbeatOperation.input.safeParse({ id: "task.1", runId: "run-a" }).success).toBe(false);
    expect(workItemsReleaseOperation.input.safeParse({ id: "task.1", runId: "run-a" }).success).toBe(false);

    const before = await row(id);
    const missing = { ...owner, leaseToken: undefined as unknown as string };
    await expect(adapter.heartbeat(missing)).rejects.toThrow();
    await expect(adapter.release(missing)).rejects.toThrow();
    for (const refusal of [
      () => adapter.heartbeat({ ...owner, leaseToken: randomUUID() }),
      () => adapter.release({ ...owner, leaseToken: randomUUID() }),
      () => adapter.release({ ...owner, principalId: "someone-else" }),
    ]) {
      await expect(refusal()).rejects.toMatchObject({ name: "WorkItemLeaseConflictError" });
    }
    expect(await row(id)).toEqual(before);

    await expect(adapter.release(owner)).resolves.toMatchObject({ active: false });
    expect((await adapter.getMany([id])).size).toBe(0);

    // A successor lease gets a new token; the released one is stale and changes nothing.
    const successor = await adapter.claim({ id, principalId, runId: "run-a", command: "/reclaim" });
    expect(successor.leaseToken).not.toBe(claim.leaseToken);
    const held = await row(id);
    await expect(adapter.heartbeat(owner)).rejects.toMatchObject({ name: "WorkItemLeaseConflictError" });
    await expect(adapter.release(owner)).rejects.toMatchObject({ name: "WorkItemLeaseConflictError" });
    expect(await row(id)).toEqual(held);
  });
});
