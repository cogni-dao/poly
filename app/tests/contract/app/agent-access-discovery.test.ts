// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/contract/app/agent-access-discovery`
 * Purpose: Pin machine discovery for self-list/request/poll and scoped
 *   account read.
 * Scope: Public discovery JSON only; auth behavior lives in route tests.
 * Invariants: a newly registered agent can discover every next API action.
 * Side-effects: none
 * @internal
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@/shared/env", () => ({
  serverEnv: () => ({ APP_BUILD_SHA: "test-sha" }),
}));

vi.mock("@/shared/config/repoSpec.server", () => ({
  getNodeName: () => "Poly",
  getNodeHook: () => "Test hook",
  getNodeMission: () => "Test mission",
  getNodeBrandIcon: () => "icon",
  getNodeBrandColor: () => "#000000",
  getNodeThumbnail: () => "thumbnail",
}));

import { GET } from "@/app/.well-known/agent.json/route";

describe("agent access discovery", () => {
  it("publishes self-list, request, and scoped P/L actions with schemas", async () => {
    const response = await GET(
      new Request("http://0.0.0.0:3000/.well-known/agent.json", {
        headers: {
          "x-forwarded-host": "poly.example.test",
          "x-forwarded-proto": "https",
        },
      })
    );
    const body = (await response.json()) as {
      actions: Record<string, Record<string, unknown>>;
    };

    expect(body.actions.listOwnAgentAccessRequests).toMatchObject({
      method: "GET",
      endpoint: "https://poly.example.test/api/v1/agent/access-requests",
      auth: { type: "bearer" },
    });
    expect(body.actions.requestAgentAccess).toMatchObject({
      method: "POST",
      endpoint: "https://poly.example.test/api/v1/agent/access-requests",
      auth: { type: "bearer" },
    });
    // An agent polls its own list (the shared plane has no per-request poll route).
    expect(body.actions).not.toHaveProperty("pollAgentAccess");
    expect(body.actions.readCopyTradePnl).toMatchObject({
      method: "GET",
      endpoint:
        "https://poly.example.test/api/v1/poly/research/copy-trade-pnl",
      auth: { type: "bearer", requiredScope: "account:read" },
    });
    for (const action of [
      body.actions.listOwnAgentAccessRequests,
      body.actions.requestAgentAccess,
      body.actions.readCopyTradePnl,
    ]) {
      expect(action).toHaveProperty("inputSchema");
      expect(action).toHaveProperty("outputSchema");
    }
  });

  it("publishes the complete canonical work-item lifecycle", async () => {
    const response = await GET(
      new Request("http://0.0.0.0:3000/.well-known/agent.json", {
        headers: {
          "x-forwarded-host": "poly.example.test",
          "x-forwarded-proto": "https",
        },
      })
    );
    const body = (await response.json()) as {
      endpoints: Record<string, string>;
      actions: Record<string, Record<string, unknown>>;
    };

    expect(body.endpoints).toMatchObject({
      workItems: "https://poly.example.test/api/v1/work/items",
      workItemClaims:
        "https://poly.example.test/api/v1/work/items/{id}/claims",
      workItemHeartbeat:
        "https://poly.example.test/api/v1/work/items/{id}/heartbeat",
      workItemCoordination:
        "https://poly.example.test/api/v1/work/items/{id}/coordination",
    });

    const expected = {
      listWorkItems: ["GET", "https://poly.example.test/api/v1/work/items"],
      createWorkItem: ["POST", "https://poly.example.test/api/v1/work/items"],
      getWorkItem: ["GET", "https://poly.example.test/api/v1/work/items/{id}"],
      updateWorkItem: ["PATCH", "https://poly.example.test/api/v1/work/items/{id}"],
      claimWorkItem: [
        "POST",
        "https://poly.example.test/api/v1/work/items/{id}/claims",
      ],
      heartbeatWorkItem: [
        "POST",
        "https://poly.example.test/api/v1/work/items/{id}/heartbeat",
      ],
      releaseWorkItem: [
        "DELETE",
        "https://poly.example.test/api/v1/work/items/{id}/claims?runId={runId}&leaseToken={leaseToken}",
      ],
      getWorkItemCoordination: [
        "GET",
        "https://poly.example.test/api/v1/work/items/{id}/coordination",
      ],
    } as const;
    // Hard delete is retired with HTTP 410 (task.1791071023); discovery no longer offers it.
    expect(body.actions).not.toHaveProperty("deleteWorkItem");

    for (const [name, [method, endpoint]] of Object.entries(expected)) {
      expect(body.actions[name]).toMatchObject({
        method,
        endpoint,
        auth: { type: "bearer" },
      });
      expect(body.actions[name]).toHaveProperty("inputSchema");
      expect(body.actions[name]).toHaveProperty("outputSchema");
    }
  });

  it("publishes agentMe, mcp endpoint, and MCP metadata", async () => {
    const response = await GET(
      new Request("http://0.0.0.0:3000/.well-known/agent.json", {
        headers: {
          "x-forwarded-host": "poly.example.test",
          "x-forwarded-proto": "https",
        },
      })
    );
    const body = (await response.json()) as {
      endpoints: Record<string, string>;
      mcp: Record<string, unknown>;
    };

    expect(body.endpoints.agentMe).toBe(
      "https://poly.example.test/api/v1/agent/me"
    );
    expect(body.endpoints.mcp).toBe("https://poly.example.test/api/v1/mcp");
    expect(body.mcp).toEqual({
      endpoint: "https://poly.example.test/api/v1/mcp",
      transport: "streamable-http",
      auth: "bearer",
      webMcp: true,
    });
  });
});
