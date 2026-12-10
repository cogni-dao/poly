// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/work-items-claim-overlay`
 * Purpose: Prove Poly composes Doltgres content with ONE lease authority, the node-template shape (task.1791071023, task.0056).
 * Scope: `createPolyWorkItemStore` with the content adapter stubbed and a fake lease port; no database.
 * Invariants:
 *   - BOUNDED_CLAIM_OVERLAY: `list` reads leases once, for exactly the page's ids; summary and board reads never read leases.
 *   - ONE_LEASE_AUTHORITY: heartbeat and release go only to the lease port, with the caller's token; content is never read or written.
 *   - BRIDGE_WRITER_LOCK + ONE_PATCH_ENFORCER: the content adapter keeps `bridge` and Poly's id floor, and owns every patch.
 * Side-effects: none
 * Links: src/adapters/server/db/doltgres/work-items-adapter.ts
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const content = {
  get: vi.fn(),
  patch: vi.fn(),
  list: vi.fn(),
  listSummaries: vi.fn(),
  listBoardColumns: vi.fn(),
  listRelations: vi.fn(),
};
const leases = {
  claim: vi.fn(),
  heartbeat: vi.fn(),
  release: vi.fn(),
  getMany: vi.fn(),
};

vi.mock("@cogni/work-items/adapters/doltgres", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  DoltgresWorkItemAdapter: vi.fn(function ContentAdapter() {
    return content;
  }),
}));

import { DoltgresWorkItemAdapter } from "@cogni/work-items/adapters/doltgres";
import { createPolyWorkItemStore } from "@/adapters/server/db/doltgres/work-items-adapter";

const item = (id: string) => ({ id, title: id, type: "task", status: "needs_implement" });
const lease = (id: string, active = true) => ({
  id,
  runId: "run-1",
  leaseToken: "00000000-0000-4000-8000-000000000001",
  claimedAt: "2026-12-10T00:00:00.000Z",
  expiresAt: "2026-12-10T00:05:00.000Z",
  lastCommand: "/implement",
  active,
});
const store = (options = {}) => createPolyWorkItemStore({} as never, leases, undefined, options);

describe("createPolyWorkItemStore lease composition (task.1791071023)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("projects leases with one read of exactly the page's ids; summaries and boards never read leases", async () => {
    content.list.mockResolvedValue({
      items: [item("task.5001"), item("task.5002")],
      pageInfo: { endCursor: null, hasMore: false },
    });
    leases.getMany.mockResolvedValue(new Map([["task.5001", lease("task.5001")]]));
    content.listSummaries.mockResolvedValue({ items: [], pageInfo: { endCursor: null, hasMore: false } });
    content.listBoardColumns.mockResolvedValue({ columns: [], queryCount: 1 });
    const adapter = store();

    const page = await adapter.list({ limit: 2 });
    await adapter.listSummaries({ limit: 25 });
    await adapter.listBoardColumns?.({ limit: 20 }, ["needs_design"], 20);

    expect(leases.getMany).toHaveBeenCalledTimes(1);
    expect(leases.getMany).toHaveBeenCalledWith(["task.5001", "task.5002"]);
    expect(page.items[0]).toMatchObject({ id: "task.5001", claimedByRun: "run-1", lastCommand: "/implement" });
    expect(page.items[1]).not.toHaveProperty("claimedByRun");
  });

  it("claims only an existing item; heartbeat and release pass the token to the lease port and never touch content", async () => {
    const adapter = store();
    content.get.mockResolvedValueOnce(null);
    await expect(
      adapter.claim({ id: "task.5009" as never, runId: "run-1", principalId: "p", command: "/implement" })
    ).rejects.toThrow("Work item not found: task.5009");
    expect(leases.claim).not.toHaveBeenCalled();

    const owner = { id: "task.5001" as never, runId: "run-1", principalId: "p", leaseToken: lease("task.5001").leaseToken };
    leases.heartbeat.mockResolvedValue(lease("task.5001"));
    leases.release.mockResolvedValue(lease("task.5001", false));
    content.get.mockClear();

    await expect(adapter.heartbeat(owner)).resolves.toMatchObject({ active: true });
    await expect(adapter.release(owner)).resolves.toMatchObject({ active: false });

    expect(leases.heartbeat).toHaveBeenCalledWith(owner);
    expect(leases.release).toHaveBeenCalledWith(owner);
    expect(content.get).not.toHaveBeenCalled();
    expect(content.patch).not.toHaveBeenCalled();
  });

  it("keeps the bridge writer lock and Poly's id floor, and routes every patch through content (task.0086)", async () => {
    const entryResolver = { resolve: vi.fn() } as never;
    content.patch.mockResolvedValue(item("task.5001"));
    const adapter = store({ entryResolver });
    const input = { id: "task.5001", reason: "test change", cites: [{ id: "change-history-design" }], set: { title: "t" } } as never;

    await adapter.patch(input, { actor: "agent-1" });

    expect(DoltgresWorkItemAdapter).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ entryResolver, writerLockProtocol: "bridge", idFloor: 5000 })
    );
    expect(content.patch).toHaveBeenCalledWith(input, { actor: "agent-1" });
    expect(leases.getMany).not.toHaveBeenCalled();
  });
});
