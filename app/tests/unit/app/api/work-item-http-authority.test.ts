// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeCaller, type AgentGrantsStore } from "@cogni/agent-grants";
import { workItemUpdateContract } from "@cogni/shared-ai-tools";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(), kind: vi.fn(), patch: vi.fn(), record: vi.fn(),
}));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({ agentAuthority: { authorizeRoute: mocks.authorize }, workItemArtifacts: {} }),
}));
vi.mock("@/app/_lib/auth/request-identity", () => ({ resolveRequestActorKind: mocks.kind }));
vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/app/_facades/work/items.server", () => ({
  getWorkItem: vi.fn(), patchWorkItem: mocks.patch,
  WorkItemForbiddenError: class extends Error {}, WorkItemNotFoundError: class extends Error {},
}));
vi.mock("@cogni/work-items", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cogni/work-items")>()),
  recordWorkItemArtifact: mocks.record,
}));
vi.mock("@/bootstrap/http", () => ({
  wrapRouteHandlerWithLogging: (config: { routeId: string }, handler: (...args: never[]) => unknown) =>
    (request: Request, context: unknown) => handler(
      { reqId: "test", routeId: config.routeId, log: { info: vi.fn(), error: vi.fn() } } as never,
      request as never, { id: "caller" } as never, context as never,
    ),
}));

import { PATCH } from "@/app/api/v1/work/items/[id]/route";
import { POST } from "@/app/api/v1/work/items/[id]/artifacts/route";

const context = { params: Promise.resolve({ id: "task.1" }) };
const request = (method: string, body: unknown) => new Request("http://localhost", {
  method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

describe("work-item HTTP authority", () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.kind.mockResolvedValue("agent"); });
  for (const [method, invoke, toolId, routeId] of [
    ["PATCH", PATCH, "core__work_item_update", "work.items.patch"],
    ["POST", POST, "core__work_item_artifact_record", "work.items.artifacts.create"],
  ] as const) {
    it.each([
      [{ decision: "deny", code: "policy_denied", reason: "no_role" }, 403],
      [{ decision: "deny", code: "authz_unavailable", reason: "store_unavailable" }, 503],
    ])("%s refuses before mutation", async (decision, status) => {
      mocks.authorize.mockResolvedValue(decision);
      const response = await invoke(request(method, {}) as never, context);
      expect(response.status).toBe(status);
      expect(mocks.patch).not.toHaveBeenCalled();
      expect(mocks.record).not.toHaveBeenCalled();
      expect(mocks.authorize).toHaveBeenCalledWith({ toolId, routeId, userId: "caller", via: "bearer" });
    });
    it(`${method} fails closed if authority throws`, async () => {
      mocks.authorize.mockRejectedValue(new Error("offline"));
      expect((await invoke(request(method, {}) as never, context)).status).toBe(503);
      expect(mocks.patch).not.toHaveBeenCalled();
      expect(mocks.record).not.toHaveBeenCalled();
    });
  }
  it("allows an approved PATCH and stamps the caller", async () => {
    mocks.authorize.mockResolvedValue({ decision: "allow", basis: "role" });
    mocks.patch.mockRejectedValue(new Error("writer reached"));
    await expect(PATCH(request("PATCH", { reason: "test", set: { title: "new" } }) as never, context)).rejects.toThrow("writer reached");
    expect(mocks.patch).toHaveBeenCalledWith(expect.anything(), { id: "caller" }, expect.anything());
  });
  it("allows an approved artifact and stamps the caller", async () => {
    mocks.authorize.mockResolvedValue({ decision: "allow", basis: "role" });
    mocks.record.mockResolvedValue({ status: 200, body: {}, log: { event: "work.items.artifact_recorded" } });
    expect((await POST(request("POST", {}) as never, context)).status).toBe(200);
    expect(mocks.record).toHaveBeenCalledWith(expect.anything(), "task.1", expect.objectContaining({ actor: "caller" }), {});
  });
  it("uses the published decision against the caller's live role", async () => {
    const hasLiveRole = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const store = { hasLiveRole } as unknown as AgentGrantsStore;
    const requires = workItemUpdateContract.requires;
    if (!requires) throw new Error("missing published declaration");
    mocks.authorize.mockImplementation(({ userId, via }) =>
      authorizeCaller(store, async () => "denied", { userId, via, requires }));
    const denied = await PATCH(request("PATCH", {}) as never, context);
    expect(denied.status).toBe(403);
    mocks.patch.mockRejectedValue(new Error("writer reached"));
    await expect(PATCH(request("PATCH", { reason: "test", set: { title: "new" } }) as never, context)).rejects.toThrow("writer reached");
    expect(hasLiveRole).toHaveBeenCalledWith("caller", "work_item:transition");
  });
});
