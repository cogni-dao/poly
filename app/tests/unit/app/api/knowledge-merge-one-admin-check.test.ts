// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/app/api/knowledge-merge-one-admin-check`
 * Purpose: The defect (bug.5677): knowledge-store 0.21.0 merge and foreign close call `nodeAdmin`, poly wired none, and the typed
 *   refusal fell through `mapError`, so every merge and reject returned 500. Merge and close of another's inbox are now the one
 *   `agentAuthority.adminCheck` on the caller's own user id (wallets bound to that user), for a session and a bearer alike.
 * Scope: The REAL merge and close routes (real wrapper, real handler), the REAL contribution service and the REAL agent authority;
 *   only the SQL tag, the session resolver and the contribution port are fakes. No database.
 * Invariants: ONE_ADMIN_CHECK, SAME_DOOR, FAIL_CLOSED_WITH_DISTINCTION (403 authz_denied / 503 authz_unavailable, never 500).
 * Side-effects: none
 * Links: src/bootstrap/node-admin-gate.ts, src/app/api/v1/knowledge/contributions/_handlers.ts, bug.5677
 */

import { CORE_TOOL_BUNDLE } from "@cogni/ai-tools";
import { createContributionService, type NodeAdminAuthority } from "@cogni/knowledge-store";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { type AgentAuthoritySql, createAgentToolAuthority } from "@/bootstrap/agent-authority";
import { createAdminCheckNodeAdminAuthority } from "@/bootstrap/node-admin-gate";

const fake = vi.hoisted(() => ({ container: undefined as unknown, user: null as unknown }));
vi.mock("@/bootstrap/container", () => ({ getContainer: () => fake.container }));
vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn(async () => fake.user) }));

import { POST as CLOSE } from "@/app/api/v1/knowledge/contributions/[id]/close/route";
import { POST as MERGE } from "@/app/api/v1/knowledge/contributions/[id]/merge/route";

const APPROVER_WALLET = "0xApprover";
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() };
log.child.mockReturnValue(log);

/** user id -> bound wallets. The login wallet on the session is always null: the door must not read it. */
const wallets: Record<string, string[]> = {
  "approver-user": [APPROVER_WALLET],
  "other-user": ["0xNotListed"],
};
const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const text = strings.join("?");
  if (text.includes("FROM user_bindings")) return (wallets[String(values[0])] ?? []).map((external_id) => ({ external_id }));
  return [];
}) as unknown as AgentAuthoritySql;
(sql as unknown as { begin: unknown }).begin = async (fn: (t: unknown) => Promise<unknown>) => fn(sql);

const port = {
  getById: vi.fn(async () => ({ state: "open", principalId: "someone", principalKind: "agent" })),
  touchedIds: vi.fn(async () => ({ headCommit: "h1", knowledgeIds: ["throwaway"], citations: [] })),
  merge: vi.fn(async () => ({ commitHash: "m1" })),
  close: vi.fn(async () => undefined),
};

const call = (route: "merge" | "close", id: string, via: "session" | "bearer") => {
  fake.user = { id, walletAddress: null, displayName: null, avatarColor: null, via };
  const handler = route === "merge" ? MERGE : CLOSE;
  return handler(
    new NextRequest(`https://node.example/api/v1/knowledge/contributions/c1/${route}`, {
      method: "POST",
      headers: via === "bearer" ? { authorization: "Bearer cogni_ag_sk_v1_fake" } : {},
      body: route === "merge" ? "{}" : JSON.stringify({ reason: "not useful" }),
    }),
    { params: Promise.resolve({ id: "c1" }) } as never
  );
};

const wire = (roster: NodeAdminAuthority) => {
  const authority = createAgentToolAuthority({
    sql,
    nodeAdmin: roster,
    log: log as never,
    toolBundle: CORE_TOOL_BUNDLE as never,
    ensureBillingAccount: async () => "ba-1",
  });
  fake.container = {
    log,
    config: { unhandledErrorPolicy: "respond_500" },
    clock: { now: () => "2026-12-01T00:00:00.000Z" },
    agentAuthority: authority,
    // The container's wiring: the kind-based gate is open, the one admin check decides.
    knowledgeContributionService: createContributionService({
      port: port as never,
      canMergeKnowledge: () => true,
      rateLimit: { maxOpenPerPrincipal: 10 },
      gates: [],
      nodeAdmin: createAdminCheckNodeAdminAuthority(() => authority.adminCheck),
    }),
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  log.child.mockReturnValue(log);
  wire({
    check: async (actor) =>
      actor.walletAddress === APPROVER_WALLET ? { ok: true } : { ok: false, errorCode: "authz_denied" },
  });
});

describe("knowledge merge and reject are one admin door (bug.5677)", () => {
  it("a bound approver merges (200) by session and by bearer, though the session login wallet is null", async () => {
    expect((await call("merge", "approver-user", "session")).status).toBe(200);
    expect((await call("merge", "approver-user", "bearer")).status).toBe(200);
    expect(port.merge).toHaveBeenCalledTimes(2);
  });

  it("a bound approver closes another principal's inbox (200)", async () => {
    expect((await call("close", "approver-user", "session")).status).toBe(200);
    expect(port.close).toHaveBeenCalledTimes(1);
  });

  it("a user whose bound wallet is not listed gets 403 authz_denied on merge and close; nothing is written", async () => {
    const denied = await call("merge", "other-user", "session");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ errorCode: "authz_denied" });
    expect((await call("close", "other-user", "bearer")).status).toBe(403);
    expect(port.merge).not.toHaveBeenCalled();
    expect(port.close).not.toHaveBeenCalled();
  });

  it("an author closes their own inbox without the admin check", async () => {
    port.getById.mockResolvedValueOnce({ state: "open", principalId: "other-user", principalKind: "user" });
    expect((await call("close", "other-user", "session")).status).toBe(200);
  });

  it("an unavailable roster returns 503 authz_unavailable, never 500, and hides the raw reason", async () => {
    wire({ check: async () => ({ ok: false, errorCode: "authz_unavailable", reason: "no_node_admins_configured" }) });
    const res = await call("merge", "approver-user", "session");
    expect(res.status).toBe(503);
    const body = JSON.stringify(await res.json());
    expect(body).toContain("authz_unavailable");
    expect(body).not.toContain("no_node_admins_configured");
    expect(port.merge).not.toHaveBeenCalled();
  });
});

describe("a refusal from another module instance still maps to 403 (bug.5677 prod)", () => {
  it("matches NodeAdminRequiredError by name and status, not only by class", async () => {
    const foreign = Object.assign(new Error("knowledge.contributions.merge requires node admin"), {
      name: "NodeAdminRequiredError",
      errorCode: "authz_denied",
      status: 403,
      action: "knowledge.contributions.merge",
      reason: null,
    });
    (fake.container as { knowledgeContributionService: unknown }).knowledgeContributionService = {
      merge: vi.fn(async () => {
        throw foreign;
      }),
    };
    const res = await call("merge", "other-user", "session");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ errorCode: "authz_denied" });
  });
});
