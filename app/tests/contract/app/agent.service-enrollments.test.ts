// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { AgentRolesError } from "@cogni/agent-grants";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyMock = vi.fn();
const requestServiceAccessMock = vi.fn();
const logErrorMock = vi.fn();

vi.mock("@/bootstrap/container", () => ({
  getContainer: () => ({
    serviceAuth: { verify: verifyMock },
    agentAuthority: { requestServiceAccess: requestServiceAccessMock },
  }),
}));

vi.mock("@/bootstrap/http", () => ({
  wrapPublicRoute:
    (_cfg: unknown, handler: (ctx: unknown, req: NextRequest) => Promise<Response>) =>
    (req: NextRequest) =>
      handler({ log: { error: logErrorMock } }, req),
}));

import { POST } from "@/app/api/v1/public/agent/service-enrollments/route";

function makeReq(body: unknown, auth?: string) {
  return new NextRequest("https://poly.cognidao.org/api/v1/public/agent/service-enrollments", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(auth ? { authorization: auth } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/v1/public/agent/service-enrollments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 401 when bearer assertion is missing", async () => {
    const res = await POST(makeReq({ scope: "work_item:read" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("returns 400 on invalid JSON or bad scope shape", async () => {
    expect((await POST(makeReq("{bad", "Bearer a.b.c"))).status).toBe(400);
    expect((await POST(makeReq({ scope: "bad scope!" }, "Bearer a.b.c"))).status).toBe(400);
  });

  it("returns 503 when JWKS is unavailable and 401 when assertion is invalid", async () => {
    verifyMock.mockResolvedValueOnce({ ok: false, code: "jwks_unavailable" });
    expect((await POST(makeReq({ scope: "work_item:read" }, "Bearer a.b.c"))).status).toBe(503);

    verifyMock.mockResolvedValueOnce({ ok: false, code: "untrusted_issuer" });
    expect((await POST(makeReq({ scope: "work_item:read" }, "Bearer a.b.c"))).status).toBe(401);
  });

  it("returns 201 pending for a new enrollment and 200 granted for existing grant", async () => {
    verifyMock.mockResolvedValue({
      ok: true,
      issuer: "https://cognidao.org",
      service: "merge-gate",
      scope: "work_item:read",
    });
    requestServiceAccessMock.mockResolvedValueOnce({ state: "pending", created: true });
    const created = await POST(makeReq({ scope: "work_item:read" }, "Bearer a.b.c"));
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ status: "pending" });

    requestServiceAccessMock.mockResolvedValueOnce({ state: "granted", created: false });
    const existing = await POST(makeReq({ scope: "work_item:read" }, "Bearer a.b.c"));
    expect(existing.status).toBe(200);
    expect(await existing.json()).toEqual({ status: "granted" });
  });

  it("maps AgentRolesError codes to 400/429", async () => {
    verifyMock.mockResolvedValue({
      ok: true,
      issuer: "https://cognidao.org",
      service: "merge-gate",
      scope: "work_item:read",
    });
    requestServiceAccessMock.mockRejectedValueOnce(new AgentRolesError("invalid_scope", "bad"));
    expect((await POST(makeReq({ scope: "work_item:read" }, "Bearer a.b.c"))).status).toBe(400);

    requestServiceAccessMock.mockRejectedValueOnce(new AgentRolesError("too_many_requests", "cap"));
    expect((await POST(makeReq({ scope: "work_item:read" }, "Bearer a.b.c"))).status).toBe(429);
  });
});
