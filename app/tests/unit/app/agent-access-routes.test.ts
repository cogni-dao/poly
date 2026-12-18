// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/agent-access-routes`
 * Purpose: Handler-level proof of the two routes that replaced Poly's own grant routes (migration 0093): the account owner's own table
 *   `/api/v1/agent-access/mine` (a session or the owner's own key) and the agent's ask `/api/v1/agent/access-requests`.
 * Scope: The real route files and the real `@cogni/agent-grants/http` cores; session, container and the route wrapper are the only fakes.
 * Invariants: SAME_DOOR (a session and a bearer reach the same core; bug.0112), SESSION_POST_ORIGIN (a session write needs Poly's canonical Origin),
 *   SELF_REQUEST_ONLY (the principal is the caller, never the body).
 * Side-effects: none
 * Links: src/app/api/v1/agent-access/mine/route.ts, src/app/api/v1/agent/access-requests/route.ts
 * @internal
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  agentUser: vi.fn(),
  listMine: vi.fn(),
  turnMineOn: vi.fn(),
  turnMineOff: vi.fn(),
  previewAsk: vi.fn(),
  origin: vi.fn(),
  requestAccess: vi.fn(),
  listOwnAccess: vi.fn(),
  actorKind: vi.fn(),
}));

vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: () => io.agentUser() }));
vi.mock("@/app/_lib/auth/request-identity", () => ({ resolveRequestActorKind: () => io.actorKind() }));
vi.mock("@/app/_lib/approval-origin", () => ({ resolveAgentApprovalOrigin: () => io.origin() }));
vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    agentAuthority: {
      scopeKinds: { "account:read": "account" },
      listMine: io.listMine,
      turnMineOn: io.turnMineOn,
      turnMineOff: io.turnMineOff,
      previewAsk: io.previewAsk,
      requestAccess: io.requestAccess,
      listOwnAccess: io.listOwnAccess,
    },
  }),
}));
vi.mock("@/bootstrap/http", () => ({
  wrapRouteHandlerWithLogging:
    (_cfg: unknown, handler: (ctx: unknown, req: Request, user: unknown) => Promise<Response>) =>
    async (req: Request) => {
      const ctx = { log: { error: vi.fn(), info: vi.fn() } };
      const cfg = _cfg as { auth?: { mode?: string; getSessionUser?: () => Promise<unknown> } };
      if (cfg.auth?.mode === "required") {
        const user = await cfg.auth.getSessionUser?.();
        if (!user) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        return handler(ctx, req, user);
      }
      return handler(ctx, req, undefined);
    },
}));

import { GET as askList, POST as askCreate } from "@/app/api/v1/agent/access-requests/route";
import { DELETE, GET, POST } from "@/app/api/v1/agent-access/mine/route";
import { POST as preview } from "@/app/api/v1/agent-access/mine/preview/route";

const mine = "http://0.0.0.0:3000/api/v1/agent-access/mine";
const ownOrigin = { origin: "https://poly.example", host: "poly.example" };
const write = (method: string, headers: Record<string, string> = {}, body: unknown = { token: "x".repeat(43) }) =>
  new Request(mine, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  io.agentUser.mockResolvedValue({ id: "agent-fixture" });
  io.actorKind.mockResolvedValue("agent");
  io.listMine.mockResolvedValue({ permissions: [], more: 0 });
  io.turnMineOn.mockResolvedValue({ changed: true });
  io.turnMineOff.mockResolvedValue({ changed: true });
  io.previewAsk.mockResolvedValue(null);
  io.origin.mockReturnValue("https://poly.example");
});

describe("/api/v1/agent-access/mine (the account owner: a session or its own key, SAME_DOOR)", () => {
  const asPerson = () => {
    io.agentUser.mockResolvedValue({ id: "person-fixture" });
    io.actorKind.mockResolvedValue("user");
  };

  it("lists the signed-in person's own table", async () => {
    asPerson();
    const res = await GET(new Request(mine));
    expect(res.status).toBe(200);
    expect(io.listMine).toHaveBeenCalledWith("person-fixture");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("lets an agent that owns its account list and turn On by its own key, with no Origin (bug.0112)", async () => {
    const list = await GET(new Request(mine, { headers: { authorization: "Bearer cogni_ag_sk_v1_x" } }));
    expect(list.status).toBe(200);
    expect(io.listMine).toHaveBeenCalledWith("agent-fixture");
    const on = await POST(write("POST", { authorization: "Bearer cogni_ag_sk_v1_x" }, { principalUserId: "node-ai-fixture", scope: "account:read" }));
    expect(on.status).toBe(200);
    expect(io.turnMineOn).toHaveBeenCalledTimes(1);
    // The approver is the key's own principal; the core's one gate decides on the account it owns.
    expect(io.turnMineOn.mock.calls[0]?.[0]).toEqual({ userId: "agent-fixture", admin: null });
  });

  it("lets the owner's key turn a row Off and preview a link, with no Origin (bug.0112)", async () => {
    const off = await DELETE(write("DELETE", { authorization: "Bearer cogni_ag_sk_v1_x" }, { rowId: "00000000-0000-4000-8000-000000000001" }));
    expect(off.status).toBe(200);
    expect(io.turnMineOff.mock.calls[0]?.[0]).toEqual({ userId: "agent-fixture", admin: null });
    const look = await preview(write("POST", { authorization: "Bearer cogni_ag_sk_v1_x" }));
    expect(look.status).toBe(404); // NON_DISCLOSING: an unknown token is one answer
    expect(io.previewAsk).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the verified token does not match the resolved caller", async () => {
    io.actorKind.mockRejectedValue(new Error("invalid_principal_provenance"));
    await expect(POST(write("POST", { authorization: "Bearer cogni_ag_sk_v1_x" }, { principalUserId: "node-ai-fixture", scope: "account:read" }))).rejects.toThrow(
      "invalid_principal_provenance"
    );
    expect(io.turnMineOn).not.toHaveBeenCalled();
  });

  it("refuses every session write when no canonical origin is configured (FAIL_CLOSED), and still serves a key", async () => {
    io.origin.mockImplementation(() => {
      throw new Error("APP_BASE_URL or DOMAIN is required");
    });
    asPerson();
    const res = await POST(write("POST", ownOrigin));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "invalid_origin" });
    expect(io.turnMineOn).not.toHaveBeenCalled();
    io.agentUser.mockResolvedValue({ id: "agent-fixture" });
    io.actorKind.mockResolvedValue("agent");
    const keyed = await POST(write("POST", { authorization: "Bearer cogni_ag_sk_v1_x" }, { principalUserId: "node-ai-fixture", scope: "account:read" }));
    expect(keyed.status).toBe(200);
  });

  it("401s with no caller (no session and no valid key) before any read or write", async () => {
    io.agentUser.mockResolvedValue(null);
    for (const call of [() => GET(new Request(mine)), () => POST(write("POST", ownOrigin)), () => preview(write("POST", ownOrigin))]) {
      expect((await call()).status).toBe(401);
    }
    expect(io.listMine).not.toHaveBeenCalled();
    expect(io.turnMineOn).not.toHaveBeenCalled();
  });

  it.each([
    ["a foreign Origin", { origin: "https://evil.example", host: "poly.example" }],
    ["no Origin", { host: "poly.example" }],
    ["a null Origin", { origin: "null", host: "poly.example" }],
  ])("refuses a session write with %s as 403 invalid_origin and writes nothing", async (_name, headers) => {
    asPerson();
    for (const call of [() => POST(write("POST", headers)), () => DELETE(write("DELETE", headers))]) {
      const res = await call();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid_origin" });
    }
    expect(io.turnMineOn).not.toHaveBeenCalled();
  });

  it("turns an ask On as the signed-in person (the approver is the session, never the body)", async () => {
    asPerson();
    const res = await POST(write("POST", ownOrigin, { token: "t".repeat(43), accountId: "someone-elses" }));
    expect(res.status).toBe(200);
    expect(io.turnMineOn).toHaveBeenCalledTimes(1);
    expect(io.turnMineOn.mock.calls[0]?.[0]).toEqual({ userId: "person-fixture", admin: null });
  });
});

describe("/api/v1/agent/access-requests", () => {
  const ask = (headers: Record<string, string>, body: unknown = { scope: "account:read", principal: "someone-else" }) =>
    new Request("https://poly.example/api/v1/agent/access-requests", {
      method: "POST",
      headers: { "content-type": "application/json", host: "poly.example", ...headers },
      body: JSON.stringify(body),
    });

  it("builds the owner's link from deployment config, never from a request header", async () => {
    io.requestAccess.mockResolvedValue({ state: "pending", created: true, approvalPath: "/profile#agent-request=tok" });
    const res = await askCreate(ask({ authorization: "Bearer cogni_ag_sk_v1_x", host: "evil.example", "x-forwarded-host": "evil.example" }));
    expect(((await res.json()) as { approvalUrl?: string }).approvalUrl).toBe("https://poly.example/profile#agent-request=tok");
  });

  it("asks for the caller itself and returns the owner's one link", async () => {
    io.requestAccess.mockResolvedValue({ state: "pending", created: true, approvalPath: "/profile#agent-request=tok" });
    const res = await askCreate(ask({ authorization: "Bearer cogni_ag_sk_v1_x" }));
    expect(res.status).toBeLessThan(300);
    expect(io.requestAccess).toHaveBeenCalledWith({ principalUserId: "agent-fixture", scope: "account:read" });
    const body = (await res.json()) as { approvalUrl?: string };
    expect(body.approvalUrl).toBe("https://poly.example/profile#agent-request=tok");
  });

  it("refuses a session ask without Poly's own Origin, before any write", async () => {
    io.actorKind.mockResolvedValue("user");
    // A blank or unverifiable bearer header does not make a session a bearer: the plane is the verified token.
    for (const headers of [{}, { origin: "https://evil.example" }, { authorization: "Bearer " }]) {
      const res = await askCreate(ask(headers));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid_origin" });
    }
    expect(io.requestAccess).not.toHaveBeenCalled();
  });

  it("lets a same-origin session ask for itself and list its own asks", async () => {
    io.actorKind.mockResolvedValue("user");
    io.requestAccess.mockResolvedValue({ state: "pending", created: true, approvalPath: "/profile#agent-request=tok" });
    io.listOwnAccess.mockResolvedValue([]);
    const res = await askCreate(ask({ origin: "https://poly.example" }));
    expect(res.status).toBeLessThan(300);
    expect(io.requestAccess).toHaveBeenCalledWith({ principalUserId: "agent-fixture", scope: "account:read" });
    const list = await askList(new Request("https://poly.example/api/v1/agent/access-requests"));
    expect(list.status).toBeLessThan(300);
    expect(io.listOwnAccess).toHaveBeenCalledWith("agent-fixture");
  });
});
