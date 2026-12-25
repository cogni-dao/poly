// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authorizeRouteMock = vi.fn();
const resolveActorKindMock = vi.fn();
const getItemMock = vi.fn();
const listArtifactsMock = vi.fn();
const historyPageMock = vi.fn();
const logEventMock = vi.fn();

let workItemArtifactsValue: { artifacts: { list: typeof listArtifactsMock } } | undefined;

vi.mock("@/app/_lib/auth/session", () => ({
  getSessionUser: vi.fn(),
}));

vi.mock("@/app/_lib/auth/request-identity", () => ({
  resolveRequestActorKind: (userId: string) => resolveActorKindMock(userId),
}));

vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    nodeId: "4b06359a-a859-4399-888e-a8c7a6696f7e",
    agentAuthority: { authorizeRoute: authorizeRouteMock },
    doltgresWorkItems: { get: getItemMock, historyPage: historyPageMock },
    workItemArtifacts: workItemArtifactsValue,
    knowledgeStorePort: undefined,
  }),
}));

vi.mock("@/bootstrap/http", () => ({
  wrapRouteHandlerWithLogging:
    (
      _opts: unknown,
      handler: (
        ctx: unknown,
        req: NextRequest,
        user: { id: string } | null,
        context: { params: Promise<{ id: string }> }
      ) => Promise<Response>
    ) =>
    (req: NextRequest, context: { params: Promise<{ id: string }> }) =>
      handler(
        { reqId: "req-1", routeId: "work.items.merge_readiness", log: { warn: vi.fn(), info: vi.fn() } },
        req,
        { id: "user-1" },
        context
      ),
}));

vi.mock("@/shared/observability", () => ({
  EVENT_NAMES: { WORK_ITEMS_MERGE_READINESS_READ: "work.items.merge_readiness_read" },
  logEvent: (...args: unknown[]) => logEventMock(...args),
}));

import { GET } from "@/app/api/v1/work/items/[id]/merge-readiness/route";

const PR_URL = "https://github.com/cogni-dao/poly/pull/999";
const HEAD_SHA = "a".repeat(40);

function makeReq(id: string) {
  return new NextRequest(
    `https://poly.cognidao.org/api/v1/work/items/${id}/merge-readiness?prUrl=${encodeURIComponent(PR_URL)}&headSha=${HEAD_SHA}`
  );
}

describe("GET /api/v1/work/items/[id]/merge-readiness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveActorKindMock.mockResolvedValue("agent");
    authorizeRouteMock.mockResolvedValue({ decision: "allow", basis: "role" });
    workItemArtifactsValue = { artifacts: { list: listArtifactsMock } };
    listArtifactsMock.mockResolvedValue([]);
    historyPageMock.mockResolvedValue({ entries: [], nextCursor: null });
  });

  it("returns 403 policy_denied when bearer lacks work_item:read grant", async () => {
    authorizeRouteMock.mockResolvedValueOnce({
      decision: "deny",
      code: "policy_denied",
      reason: "no_role",
    });
    const res = await GET(makeReq("task.1"), { params: Promise.resolve({ id: "task.1" }) });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "policy_denied", code: "policy_denied" });
    expect(logEventMock).toHaveBeenCalled();
  });

  it("returns 503 when workItemArtifacts is unavailable", async () => {
    workItemArtifactsValue = undefined;
    const res = await GET(makeReq("task.1"), { params: Promise.resolve({ id: "task.1" }) });
    expect(res.status).toBe(503);
  });

  it("returns 200 work.merge-readiness.v1 receipt with ok=false when artifacts are missing", async () => {
    getItemMock.mockResolvedValueOnce({
      id: "task.1",
      revision: 3,
      status: "needs_design_review",
      pr: PR_URL,
      externalRefs: [],
      labels: [],
      specRefs: [],
      moves: [],
      scores: null,
      parentId: null,
    });
    const res = await GET(makeReq("task.1"), { params: Promise.resolve({ id: "task.1" }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { contractVersion: string; ok: boolean; readinessDigest: string };
    expect(body.contractVersion).toBe("work.merge-readiness.v1");
    expect(body.ok).toBe(false);
    expect(body.readinessDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});
