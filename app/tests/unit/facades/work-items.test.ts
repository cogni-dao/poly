// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@tests/unit/facades/work-items`
 * Purpose: Unit test for work items facade — verifies DTO mapping and port delegation.
 * Scope: Mocks the Doltgres port and verifies read/write delegation.
 * Invariants: PORT_VIA_CONTAINER, CONTRACTS_ARE_TRUTH
 * Side-effects: none
 * Links: src/app/_facades/work/items.server.ts
 * @internal
 */

import {
  WorkItemDtoSchema,
  workItemsListOperation,
} from "@cogni/node-contracts";
import type { WorkItem } from "@cogni/work-items";
import { toWorkItemId, workItemWriteErrorResponse } from "@cogni/work-items";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the container
vi.mock("@/bootstrap/container", () => ({
  getContainer: vi.fn(),
}));

import {
  claimWorkItem,
  createWorkItem,
  getWorkItem,
  heartbeatWorkItem,
  listWorkItems,
  patchWorkItem,
  releaseWorkItem,
  WorkItemsBackendNotReadyError,
} from "@/app/_facades/work/items.server";
import { getContainer } from "@/bootstrap/container";

const mockGetContainer = vi.mocked(getContainer);

const SAMPLE_WORK_ITEM: WorkItem = {
  id: toWorkItemId("task.0001"),
  type: "task",
  title: "Sample task",
  status: "needs_implement",
  priority: 1,
  rank: 5,
  estimate: 3,
  summary: "A test summary",
  outcome: "Expected outcome",
  projectId: toWorkItemId("proj.test"),
  parentId: undefined,
  node: "poly",
  assignees: [{ kind: "user", userId: "u1" }],
  externalRefs: [{ system: "github", kind: "pr" }],
  labels: ["test", "api"],
  specRefs: ["architecture-spec"],
  branch: "feat/task-0001",
  pr: undefined,
  reviewer: undefined,
  revision: 2,
  blockedBy: undefined,
  deployVerified: false,
  claimedByRun: undefined,
  claimedAt: undefined,
  lastCommand: undefined,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-02",
};

function createMockPort() {
  return {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    claim: vi.fn(),
    heartbeat: vi.fn(),
    release: vi.fn(),
  };
}

describe("app/_facades/work/items.server", () => {
  let mockPort: ReturnType<typeof createMockPort>;

  beforeEach(() => {
    vi.resetAllMocks();
    mockPort = createMockPort();
    mockGetContainer.mockReturnValue({
      doltgresWorkItems: mockPort,
    } as never);
  });

  describe("listWorkItems", () => {
    it("returns items mapped to contract-compliant DTOs", async () => {
      vi.mocked(mockPort.list).mockResolvedValue({
        items: [SAMPLE_WORK_ITEM],
        nextCursor: undefined,
      });

      const result = await listWorkItems({});

      expect(result.items).toHaveLength(1);
      // Verify contract compliance
      expect(() => workItemsListOperation.output.parse(result)).not.toThrow();
    });

    it("maps WorkItem fields to DTO fields correctly", async () => {
      vi.mocked(mockPort.list).mockResolvedValue({
        items: [SAMPLE_WORK_ITEM],
        nextCursor: undefined,
      });

      const result = await listWorkItems({});
      const dto = result.items[0];

      expect(dto).toBeDefined();
      expect(dto?.id).toBe("task.0001");
      expect(dto?.type).toBe("task");
      expect(dto?.title).toBe("Sample task");
      expect(dto?.status).toBe("needs_implement");
      expect(dto?.priority).toBe(1);
      expect(dto?.rank).toBe(5);
      expect(dto?.estimate).toBe(3);
      expect(dto?.projectId).toBe("proj.test");
      expect(dto?.assignees).toEqual([{ kind: "user", userId: "u1" }]);
      expect(dto?.labels).toEqual(["test", "api"]);
      expect(dto?.revision).toBe(2);
      expect(dto?.deployVerified).toBe(false);
      expect(dto?.createdAt).toBe("2026-01-01");
      expect(dto?.updatedAt).toBe("2026-01-02");
    });

    it("DTO passes schema validation", async () => {
      vi.mocked(mockPort.list).mockResolvedValue({
        items: [SAMPLE_WORK_ITEM],
        nextCursor: undefined,
      });

      const result = await listWorkItems({});
      const dto = result.items[0];
      expect(dto).toBeDefined();
      expect(() => WorkItemDtoSchema.parse(dto)).not.toThrow();
    });

    it("passes filter params to port", async () => {
      vi.mocked(mockPort.list).mockResolvedValue({
        items: [],
        nextCursor: undefined,
      });

      await listWorkItems({
        types: ["task", "bug"],
        statuses: ["needs_implement"],
        text: "search",
        projectId: "proj.test",
        limit: 50,
      });

      expect(mockPort.list).toHaveBeenCalledWith({
        types: ["task", "bug"],
        statuses: ["needs_implement"],
        text: "search",
        projectId: toWorkItemId("proj.test"),
        limit: 50,
      });
    });

    it("omits undefined filter params from port query", async () => {
      vi.mocked(mockPort.list).mockResolvedValue({
        items: [],
        nextCursor: undefined,
      });

      await listWorkItems({});

      expect(mockPort.list).toHaveBeenCalledWith({});
    });

    it("returns empty items for empty result", async () => {
      vi.mocked(mockPort.list).mockResolvedValue({
        items: [],
        nextCursor: undefined,
      });

      const result = await listWorkItems({});
      expect(result.items).toEqual([]);
    });

    it("passes through nextCursor", async () => {
      vi.mocked(mockPort.list).mockResolvedValue({
        items: [],
        nextCursor: "cursor-xyz",
      });

      const result = await listWorkItems({});
      expect(result.nextCursor).toBe("cursor-xyz");
    });
  });

  describe("getWorkItem", () => {
    it("returns DTO for existing item", async () => {
      vi.mocked(mockPort.get).mockResolvedValue(SAMPLE_WORK_ITEM);

      const result = await getWorkItem("task.0001");

      expect(result).not.toBeNull();
      expect(result?.id).toBe("task.0001");
      expect(result?.title).toBe("Sample task");
      expect(() => WorkItemDtoSchema.parse(result)).not.toThrow();
    });

    it("returns null for non-existent item", async () => {
      vi.mocked(mockPort.get).mockResolvedValue(null);

      const result = await getWorkItem("task.9999");

      expect(result).toBeNull();
    });

    it("calls port with branded WorkItemId", async () => {
      vi.mocked(mockPort.get).mockResolvedValue(null);

      await getWorkItem("task.0001");

      expect(mockPort.get).toHaveBeenCalledWith(toWorkItemId("task.0001"));
    });
  });

  describe("writes", () => {
    it("maps bounded adapter contention to backend-not-ready", async () => {
      const busy = new Error("Work-item store is busy; retry shortly");
      busy.name = "WorkItemsBusyError";
      mockPort.create.mockRejectedValue(busy);

      await expect(
        createWorkItem(
          { type: "task", title: "Sample task", node: "poly" },
          { actor: "agent-1" }
        )
      ).rejects.toBeInstanceOf(WorkItemsBackendNotReadyError);
    });

    it("creates in Doltgres with immutable principal attribution", async () => {
      mockPort.create.mockResolvedValue(SAMPLE_WORK_ITEM);

      const result = await createWorkItem(
        { type: "task", title: "Sample task", node: "poly" },
        { actor: "agent-1" }
      );

      expect(result.id).toBe("task.0001");
      expect(mockPort.create).toHaveBeenCalledWith(
        { type: "task", title: "Sample task", node: "poly" },
        { actor: "agent-1" }
      );
    });

    it("passes extended patch fields to Doltgres", async () => {
      mockPort.patch.mockResolvedValue({
        ...SAMPLE_WORK_ITEM,
        deployVerified: true,
      });

      await patchWorkItem(
        { id: "task.0001", reason: "test change", set: { deployVerified: true, blockedBy: null } },
        { actor: "agent-1" }
      );

      expect(mockPort.patch).toHaveBeenCalledWith(
        {
          id: toWorkItemId("task.0001"),
          reason: "test change",
          set: { deployVerified: true, blockedBy: null },
        },
        { actor: "agent-1" }
      );
    });

    // task.0086, task.0097: the adapter is the one enforcer. Its errors pass through the facade
    // unchanged; `workItemWriteErrorResponse` (a table keyed by error name, so a copy of the
    // class bundled elsewhere still maps) answers them in the route. Nothing is swallowed.
    describe("reason and cites (task.0086)", () => {
      const foreign = (name: string, message: string, extra: object = {}) =>
        Object.assign(new Error(message), { name }, extra);
      const input = {
        id: "task.0001",
        reason: "test change",
        cites: [{ id: "change-history-design" }],
        set: { title: "t" },
      };

      it("forwards reason and cites to the Doltgres port", async () => {
        mockPort.patch.mockResolvedValue(SAMPLE_WORK_ITEM);

        await patchWorkItem(input, { actor: "agent-1" });

        expect(mockPort.patch).toHaveBeenCalledWith(
          {
            id: toWorkItemId("task.0001"),
            reason: "test change",
            cites: [{ id: "change-history-design" }],
            set: { title: "t" },
          },
          { actor: "agent-1" }
        );
      });

      it("passes an unresolved cite through for the package to map to 400", async () => {
        mockPort.patch.mockRejectedValue(
          foreign("EntryUnresolvedError", "unresolved", { ids: ["a", "b"] })
        );
        const error = await patchWorkItem(input, { actor: "agent-1" }).catch((e) => e);
        expect(workItemWriteErrorResponse(error, "patch")).toMatchObject({
          status: 400,
          errorCode: "cite_unresolved",
          body: { ids: ["a", "b"] },
        });
      });

      it("passes an unresolved metric in moves through, mapped at set.moves", async () => {
        mockPort.patch.mockRejectedValue(
          foreign("EntryUnresolvedError", "unresolved", {
            ids: ["m"],
            field: "moves",
          })
        );
        const error = await patchWorkItem(input, { actor: "agent-1" }).catch((e) => e);
        expect(workItemWriteErrorResponse(error, "patch")?.body).toMatchObject({
          issues: [{ path: ["set", "moves"] }],
        });
        expect(workItemWriteErrorResponse(error, "create")?.body).toMatchObject({
          issues: [{ path: ["moves"] }],
        });
      });

      it("passes the cites and reason errors through with their messages", async () => {
        for (const [name, extra, status, errorCode] of [
          ["CitesUnsupportedError", {}, 400, "cites_unsupported"],
          ["ChangeReasonInvalidError", {}, 400, "reason_invalid"],
          ["CitesInvalidError", { issues: ["too many"] }, 400, "cites_invalid"],
          ["EntryResolverUnavailableError", {}, 503, "cite_resolver_unavailable"],
        ] as const) {
          mockPort.patch.mockRejectedValue(foreign(name, "boom", extra));
          const error = await patchWorkItem(input, { actor: "agent-1" }).catch(
            (e) => e
          );
          expect(error.message).toBe("boom");
          expect(workItemWriteErrorResponse(error, "patch")).toMatchObject({
            status,
            errorCode,
          });
        }
      });
    });
  });

  describe("lease cutover fence (task.1791071023)", () => {
    it("refuses claim and heartbeat without touching the lease store, and keeps release open", async () => {
      const port = { claim: vi.fn(), heartbeat: vi.fn(), release: vi.fn().mockResolvedValue(SAMPLE_WORK_ITEM) };
      mockGetContainer.mockReturnValue({ doltgresWorkItems: port } as never);
      const owner = { id: "task.0001", runId: "run-1", principalId: "agent-1" };
      for (const call of [() => claimWorkItem({ ...owner, command: "x" }), () => heartbeatWorkItem(owner)]) {
        const error = await call().catch((e) => e);
        expect(error).toBeInstanceOf(WorkItemsBackendNotReadyError);
        expect(error.message).toMatch(/^lease_cutover/);
      }
      expect(port.claim).not.toHaveBeenCalled();
      expect(port.heartbeat).not.toHaveBeenCalled();
      await releaseWorkItem(owner);
      expect(port.release).toHaveBeenCalledTimes(1);
    });
  });
});
