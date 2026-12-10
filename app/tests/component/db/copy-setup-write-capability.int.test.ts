// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/copy-setup-write-capability.int.test`
 * Purpose: Prove story.5037 capability A at its public seams, on real Postgres: `POST /api/v1/poly/account/copy-setup` and the owner's
 *   legacy target routes reach ONE guarded handler, so an approved agent can create and tune only its own leased targets on a granted
 *   account, on candidate-a only, and every refusal is the one the design names.
 * Scope: Route handlers called in-process with a mocked principal resolver (a session and a bearer are the same principal id to the
 *   route), the real app-role RLS connection, migration 0109's policies and audit table. Two tenants, five agent principals.
 * Invariants:
 *   - FAIL_CLOSED_NON_DISCLOSING: no grant, revoked, wrong scope, wrong account and a disallowed environment return the SAME 404 body.
 *     Each refusal sits beside a valid control in the same test, so a policy that refuses everyone cannot pass.
 *   - ONE_DOOR: a granted bearer gets the same outcome on the old PATCH and DELETE routes as on the new route.
 *   - CEILING_400, STALE_409, IDEMPOTENCY_409, OWN_ROWS_ONLY, LEASE_BOUNDED, AUDIT_APPEND_ONLY, PAPER_IS_A_TENANT.
 * Side-effects: IO (testcontainers Postgres)
 * Links: story.5037, task.1791071047, migrations/0109_copy_setup_write_capability.sql,
 *   https://poly.cognidao.org/knowledge/copy-setup-write-capability
 * @internal
 */

import { randomUUID } from "node:crypto";
import {
  polyCopySetupAudit,
  polyCopyTradeTargets,
} from "@cogni/db-schema/copy-trade";
import { polyWalletConnections } from "@cogni/db-schema/wallet-connections";
import { polyWalletGrants } from "@cogni/db-schema/wallet-grants";
import { toUserId, userActor } from "@cogni/ids";
import {
  deleteAccountGrants,
  seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const envState = vi.hoisted(() => ({
  deployEnvironment: "candidate-a" as string | undefined,
}));

vi.mock("@/shared/env/server-env", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/shared/env/server-env")>();
  return {
    ...actual,
    serverEnv: () => ({
      ...actual.serverEnv(),
      DEPLOY_ENVIRONMENT: envState.deployEnvironment,
    }),
  };
});

vi.mock("@/app/_lib/auth/session", () => ({
  getSessionUser: vi.fn(),
}));

// Keep the real DB resolver while avoiding unrelated application background jobs.
vi.mock("@/bootstrap/container", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/bootstrap/container")>();
  const { makeLogger } = await import("@/shared/observability");
  const wrapperDeps = {
    log: makeLogger({ component: "copy-setup-write-capability-test" }),
    clock: { now: () => "2026-12-09T00:00:00.000Z" },
    config: { unhandledErrorPolicy: "rethrow" as const },
  };
  return { ...actual, getContainer: () => wrapperDeps };
});

vi.mock("ioredis", () => ({
  default: vi.fn(function UnexpectedRedisConstruction() {
    throw new Error("copy-setup write test must not boot application Redis");
  }),
}));

import { getAppDb, withTenantScope } from "@/adapters/server/db/client";
import { getSessionUser } from "@/app/_lib/auth/session";
import { POST as applyCopySetupRoute } from "@/app/api/v1/poly/account/copy-setup/route";
import {
  DELETE as deleteTargetRoute,
  PATCH as patchTargetRoute,
} from "@/app/api/v1/poly/copy-trade/targets/[id]/route";
import { POST as createTargetRoute } from "@/app/api/v1/poly/copy-trade/targets/route";
import { derivePaperAccountAddress } from "@/features/paper-accounts";
import { billingAccounts, users } from "@/shared/db/schema";

type Tenant = { userId: string; billingAccountId: string; name: string };
type Principal = { userId: string; name: string };
// biome-ignore lint/suspicious/noExplicitAny: route bodies are asserted field by field; their shapes are the contracts under test
type ResponseBody = Record<string, any>;

function wallet(): string {
  const hex = `${randomUUID()}${randomUUID()}`.replace(/-/g, "");
  return `0x${hex}`.slice(0, 42);
}

const tenant = (name: string): Tenant => ({
  userId: randomUUID(),
  billingAccountId: randomUUID(),
  name,
});
const principal = (name: string): Principal => ({
  userId: randomUUID(),
  name,
});

function as(userId: string): void {
  vi.mocked(getSessionUser).mockResolvedValue({
    id: userId,
    walletAddress: null,
  } as never);
}

const json = (body: unknown, method: string, url: string) =>
  new NextRequest(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function apply(userId: string, body: Record<string, unknown>) {
  as(userId);
  const res = await applyCopySetupRoute(
    json(body, "POST", "http://localhost:3000/api/v1/poly/account/copy-setup"),
  );
  return { status: res.status, body: (await res.json()) as ResponseBody };
}

async function patchOld(
  userId: string,
  targetId: string,
  body: Record<string, unknown>,
) {
  as(userId);
  const res = await patchTargetRoute(
    json(
      body,
      "PATCH",
      `http://localhost:3000/api/v1/poly/copy-trade/targets/${targetId}`,
    ),
    { params: Promise.resolve({ id: targetId }) },
  );
  return { status: res.status, body: (await res.json()) as ResponseBody };
}

async function deleteOld(userId: string, targetId: string) {
  as(userId);
  const res = await deleteTargetRoute(
    new NextRequest(
      `http://localhost:3000/api/v1/poly/copy-trade/targets/${targetId}`,
      { method: "DELETE" },
    ),
    { params: Promise.resolve({ id: targetId }) },
  );
  return { status: res.status, body: (await res.json()) as ResponseBody };
}

async function targetRow(id: string) {
  const [row] = await getSeedDb()
    .select()
    .from(polyCopyTradeTargets)
    .where(eq(polyCopyTradeTargets.id, id));
  return row;
}

async function auditFor(targetId: string) {
  return getSeedDb()
    .select()
    .from(polyCopySetupAudit)
    .where(eq(polyCopySetupAudit.targetId, targetId));
}

describe("copy-setup write capability (story.5037 capability A)", () => {
  const ownerA = tenant("Owner A (live)");
  const ownerB = tenant("Owner B (live)");
  const ownerP = tenant("Owner P (paper)");
  const agent = principal("Agent: write + read on A");
  const readOnlyAgent = principal("Agent: read only on A");
  const revokedAgent = principal("Agent: revoked write on A");
  const agentOnB = principal("Agent: write + read on B");
  const paperAgent = principal("Agent: write + read on P");
  const stranger = principal("Agent: no grant");
  const expiredAgent = principal("Agent: expired write grant on A");
  const agentOwnAccount = randomUUID();

  const humanTargetA = randomUUID();
  const humanWalletA = wallet();
  let agentWriteGrantA = "";

  const NOT_FOUND = { error: "not_found" };

  beforeAll(async () => {
    const seedDb = getSeedDb();
    const everyone = [
      ownerA,
      ownerB,
      ownerP,
      agent,
      readOnlyAgent,
      revokedAgent,
      agentOnB,
      paperAgent,
      stranger,
      expiredAgent,
    ];
    await seedDb.insert(users).values(
      everyone.map((entry) => ({
        id: entry.userId,
        name: entry.name,
        walletAddress: wallet(),
      })),
    );
    await seedDb.insert(billingAccounts).values([
      ...[ownerA, ownerB, ownerP].map((owner) => ({
        id: owner.billingAccountId,
        ownerUserId: owner.userId,
        balanceCredits: 0n,
      })),
      // Every registered agent owns an (empty) account of its own: SUBJECT_IS_NOT_CALLER.
      { id: agentOwnAccount, ownerUserId: agent.userId, balanceCredits: 0n },
    ]);

    const consentAt = new Date("2026-12-01T00:00:00.000Z");
    const live = (owner: Tenant) => ({
      billingAccountId: owner.billingAccountId,
      createdByUserId: owner.userId,
      kind: "privy_live" as const,
      privyWalletId: `privy-${randomUUID()}`,
      address: wallet(),
      clobApiKeyCiphertext: Buffer.from("ciphertext"),
      encryptionKeyId: "test-key",
      custodialConsentAcceptedAt: consentAt,
      custodialConsentActorKind: "user" as const,
      custodialConsentActorId: owner.userId,
      tradingApprovalsReadyAt: consentAt,
    });
    const connections = await seedDb
      .insert(polyWalletConnections)
      .values([
        live(ownerA),
        live(ownerB),
        {
          billingAccountId: ownerP.billingAccountId,
          createdByUserId: ownerP.userId,
          kind: "paper" as const,
          address: derivePaperAccountAddress(ownerP.billingAccountId),
          funderAddress: derivePaperAccountAddress(ownerP.billingAccountId),
          paperSeedUsdc: "1000.00000000",
          custodialConsentAcceptedAt: consentAt,
          custodialConsentActorKind: "user" as const,
          custodialConsentActorId: ownerP.userId,
          tradingApprovalsReadyAt: consentAt,
        },
      ])
      .returning({
        id: polyWalletConnections.id,
        billingAccountId: polyWalletConnections.billingAccountId,
        createdByUserId: polyWalletConnections.createdByUserId,
      });
    await seedDb.insert(polyWalletGrants).values(
      connections.map((connection) => ({
        billingAccountId: connection.billingAccountId,
        walletConnectionId: connection.id,
        createdByUserId: connection.createdByUserId,
        scopes: ["poly:trade:buy", "poly:trade:sell"],
        perOrderUsdcCap: "20.00",
        dailyUsdcCap: "200.00",
        hourlyFillsCap: 100,
        expiresAt: null,
      })),
    );

    const grant = (
      who: Principal,
      owner: Tenant,
      scope: string,
      revokedAt: Date | null = null,
    ) =>
      seedAccountGrant(seedDb, {
        principalId: who.userId,
        accountId: owner.billingAccountId,
        approvedBy: owner.userId,
        scope,
        expiresAt: null,
        revokedAt,
      });
    agentWriteGrantA = await grant(agent, ownerA, "poly.account:write");
    await grant(agent, ownerA, "account:read");
    await grant(readOnlyAgent, ownerA, "account:read");
    await grant(revokedAgent, ownerA, "poly.account:write", new Date());
    await grant(revokedAgent, ownerA, "account:read");
    await grant(agentOnB, ownerB, "poly.account:write");
    await grant(agentOnB, ownerB, "account:read");
    await grant(paperAgent, ownerP, "poly.account:write");
    await grant(paperAgent, ownerP, "account:read");
    // A grant that carried an end date which has passed (the package keeps the expired state for a row with an end).
    await seedAccountGrant(seedDb, {
      principalId: expiredAgent.userId,
      accountId: ownerA.billingAccountId,
      approvedBy: ownerA.userId,
      scope: "poly.account:write",
      grantedAt: new Date(Date.now() - 2 * 86_400_000),
      expiresAt: new Date(Date.now() - 86_400_000),
    });
    await grant(expiredAgent, ownerA, "account:read");

    // A human-created target on A: read-only to every agent.
    await seedDb.insert(polyCopyTradeTargets).values({
      id: humanTargetA,
      billingAccountId: ownerA.billingAccountId,
      createdByUserId: ownerA.userId,
      targetWallet: humanWalletA,
      mirrorFilterPercentile: 80,
      mirrorMaxUsdcPerTrade: "9.00",
    });
  });

  // Each test starts with no active agent target, so the 5-target limit never couples two tests through fixture order.
  afterEach(async () => {
    envState.deployEnvironment = "candidate-a";
    await getSeedDb()
      .update(polyCopyTradeTargets)
      .set({ disabledAt: new Date() })
      .where(
        and(
          inArray(polyCopyTradeTargets.billingAccountId, [
            ownerA.billingAccountId,
            ownerP.billingAccountId,
          ]),
          isNotNull(polyCopyTradeTargets.createdViaGrantId),
          isNull(polyCopyTradeTargets.disabledAt),
        ),
      );
  });

  afterAll(async () => {
    envState.deployEnvironment = "candidate-a";
    const seedDb = getSeedDb();
    const accounts = [
      ownerA.billingAccountId,
      ownerB.billingAccountId,
      ownerP.billingAccountId,
      agentOwnAccount,
    ];
    // `poly_copy_setup_audit` is append-only by design (its trigger refuses DELETE); its rows stay in the disposable test database.
    await seedDb
      .delete(polyCopyTradeTargets)
      .where(inArray(polyCopyTradeTargets.billingAccountId, accounts));
    await seedDb
      .delete(polyWalletGrants)
      .where(inArray(polyWalletGrants.billingAccountId, accounts));
    await seedDb
      .delete(polyWalletConnections)
      .where(inArray(polyWalletConnections.billingAccountId, accounts));
    await deleteAccountGrants(seedDb, accounts);
    await seedDb
      .delete(billingAccounts)
      .where(inArray(billingAccounts.id, accounts));
  });

  it("creates a leased, audited, agent-owned target for a granted agent (the valid control)", async () => {
    const targetWallet = wallet();
    const created = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: targetWallet,
      action: "set",
      sizing_policy_kind: "min_bet",
      mirror_max_usdc_per_trade: 2,
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      action: "set",
      outcome: "created",
      created_via_grant_id: agentWriteGrantA,
      replayed: false,
      target: { target_wallet: targetWallet, mirror_max_usdc_per_trade: 2 },
    });
    const leaseMs =
      new Date(created.body.agent_lease_expires_at).getTime() - Date.now();
    expect(leaseMs).toBeGreaterThan(1700_000);
    expect(leaseMs).toBeLessThanOrEqual(1800_000);

    const row = await targetRow(created.body.target.target_id);
    // The row belongs to the account owner; the agent is recorded only through its grant.
    expect(row?.createdByUserId).toBe(ownerA.userId);
    expect(row?.createdViaGrantId).toBe(agentWriteGrantA);
    const audit = await auditFor(created.body.target.target_id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      principalUserId: agent.userId,
      grantId: agentWriteGrantA,
      action: "set",
      outcome: "created",
      before: null,
    });
    expect(audit[0]?.configHash).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("refuses no grant, revoked, wrong scope and wrong account with the same 404, beside a valid control", async () => {
    const body = (account: string) => ({
      billing_account_id: account,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 1,
    });
    const control = await apply(agent.userId, body(ownerA.billingAccountId));
    expect(control.status).toBe(200);

    // Sequential: the mocked principal resolver is shared, so concurrent calls would swap principals.
    const cases: Array<[string, string, string]> = [
      ["no grant", stranger.userId, ownerA.billingAccountId],
      ["revoked write grant", revokedAgent.userId, ownerA.billingAccountId],
      ["expired write grant", expiredAgent.userId, ownerA.billingAccountId],
      ["wrong scope (account:read only)", readOnlyAgent.userId, ownerA.billingAccountId],
      ["wrong account (granted on B, writes A)", agentOnB.userId, ownerA.billingAccountId],
      ["wrong account (granted on A, writes B)", agent.userId, ownerB.billingAccountId],
      ["absent account", agent.userId, randomUUID()],
    ];
    for (const [label, who, account] of cases) {
      const refusal = await apply(who, body(account));
      expect([label, refusal.status, refusal.body]).toEqual([label, 404, NOT_FOUND]);
    }
    // Nothing was written for any refused call.
    const rows = await getSeedDb()
      .select({ id: polyCopyTradeTargets.id })
      .from(polyCopyTradeTargets)
      .where(eq(polyCopyTradeTargets.billingAccountId, ownerB.billingAccountId));
    expect(rows).toHaveLength(0);
  });

  it("refuses a delegate outside candidate-a (unset or unknown) with the same 404; the owner is never environment-gated", async () => {
    const body = () => ({
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 1,
    });
    try {
      for (const environment of ["preview", "production", undefined]) {
        envState.deployEnvironment = environment;
        const refused = await apply(agent.userId, body());
        expect(refused.status).toBe(404);
        expect(refused.body).toEqual(NOT_FOUND);
      }
      envState.deployEnvironment = "production";
      const owner = await apply(ownerA.userId, body());
      expect(owner.status).toBe(200);
      expect(owner.body.created_via_grant_id).toBeNull();
      expect(owner.body.agent_lease_expires_at).toBeNull();
    } finally {
      envState.deployEnvironment = "candidate-a";
    }
    expect((await apply(agent.userId, body())).status).toBe(200);
  });

  it("refuses above the $5 ceiling with 400 and accepts exactly $5", async () => {
    const over = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 5.01,
    });
    expect(over.status).toBe(400);
    expect(over.body.code).toBe("ceiling_exceeded");
    const atCeiling = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 5,
    });
    expect(atCeiling.status).toBe(200);
  });

  it("caps the lease at 7200 s and refreshes it on change; a stale revision is 409", async () => {
    const tooLong = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      lease_seconds: 7201,
    });
    expect(tooLong.status).toBe(400);

    const targetWallet = wallet();
    const created = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: targetWallet,
      action: "set",
      lease_seconds: 60,
    });
    expect(created.status).toBe(200);

    const stale = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: targetWallet,
      action: "set",
      mirror_filter_percentile: 90,
      expected_mirror_activated_at: "2020-01-01T00:00:00.000Z",
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("stale_target_policy");

    const updated = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: targetWallet,
      action: "set",
      mirror_filter_percentile: 90,
      lease_seconds: 7200,
      expected_mirror_activated_at: created.body.target.mirror_activated_at,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.outcome).toBe("updated");
    expect(
      new Date(updated.body.agent_lease_expires_at).getTime() - Date.now(),
    ).toBeGreaterThan(7000_000);
    const audit = await auditFor(created.body.target.target_id);
    const change = audit.find((row) => row.outcome === "updated");
    // A change records the row before it.
    expect(change?.before).toMatchObject({ mirror_filter_percentile: 75 });
  });

  it("replays a reused idempotency key with the same parameters and refuses it with others (409)", async () => {
    const body = {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 3,
      idempotency_key: `key-${randomUUID()}`,
    };
    const first = await apply(agent.userId, body);
    expect(first.status).toBe(200);
    const replay = await apply(agent.userId, body);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ ...first.body, replayed: true });
    expect(await auditFor(first.body.target.target_id)).toHaveLength(1);

    const reused = await apply(agent.userId, {
      ...body,
      mirror_max_usdc_per_trade: 4,
    });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe("idempotency_key_reused");
  });

  it("keeps human-created targets read-only to agents on both routes; the owner still changes them", async () => {
    const before = await targetRow(humanTargetA);
    expect(before).toBeDefined();
    if (!before) return;
    const revision = before.mirrorActivatedAt.toISOString();

    const viaNew = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: humanWalletA,
      action: "disable",
    });
    expect(viaNew.status).toBe(409);
    expect(viaNew.body.code).toBe("target_not_agent_created");
    const viaOld = await deleteOld(agent.userId, humanTargetA);
    expect(viaOld.status).toBe(409);
    expect(viaOld.body.code).toBe("target_not_agent_created");
    expect((await targetRow(humanTargetA))?.disabledAt).toBeNull();

    // RLS backstop under the app check: a direct UPDATE by the agent touches no human row.
    const touched = await withTenantScope(
      getAppDb(),
      userActor(toUserId(agent.userId)),
      async (tx) =>
        tx
          .update(polyCopyTradeTargets)
          .set({ mirrorFilterPercentile: 51 })
          .where(eq(polyCopyTradeTargets.id, humanTargetA))
          .returning({ id: polyCopyTradeTargets.id }),
    );
    expect(touched).toHaveLength(0);

    const owner = await patchOld(ownerA.userId, humanTargetA, {
      sizing_policy_kind: "auto",
      expected_mirror_activated_at: revision,
      mirror_filter_percentile: 85,
      mirror_max_usdc_per_trade: 9,
    });
    expect(owner.status).toBe(200);
    expect(owner.body.target.mirror_filter_percentile).toBe(85);
  });

  it("matches the wallet in any letter case: the owner's row stays read-only to an agent, and the agent's own row is the same row", async () => {
    const upper = (address: string) => `0x${address.slice(2).toUpperCase()}`;
    const activeRowsFor = async (address: string) =>
      getSeedDb()
        .select({ id: polyCopyTradeTargets.id })
        .from(polyCopyTradeTargets)
        .where(
          and(
            eq(polyCopyTradeTargets.billingAccountId, ownerA.billingAccountId),
            sql`lower(${polyCopyTradeTargets.targetWallet}) = lower(${address})`,
            isNull(polyCopyTradeTargets.disabledAt),
          ),
        );

    // The owner's wallet in upper case is still the owner's row: refused, and no second row appears.
    const dodge = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: upper(humanWalletA),
      action: "set",
      mirror_max_usdc_per_trade: 1,
    });
    expect(dodge.status).toBe(409);
    expect(dodge.body.code).toBe("target_not_agent_created");
    expect(await activeRowsFor(humanWalletA)).toEqual([{ id: humanTargetA }]);

    // Valid control: the agent creates a new wallet in upper case, then tunes it in lower case. One row, updated in place.
    const ownWallet = wallet();
    const created = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: upper(ownWallet),
      action: "set",
      mirror_max_usdc_per_trade: 1,
    });
    expect(created.status).toBe(200);
    const tuned = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: ownWallet,
      action: "set",
      expected_mirror_activated_at: created.body.target.mirror_activated_at,
      mirror_max_usdc_per_trade: 2,
    });
    expect(tuned.status).toBe(200);
    expect(tuned.body.outcome).toBe("updated");
    expect(tuned.body.target.target_id).toBe(created.body.target.target_id);
    expect(await activeRowsFor(ownWallet)).toEqual([{ id: created.body.target.target_id }]);
  });

  it("refuses an agent row above the ceiling or with an unbounded sizing kind at the database too (RLS WITH CHECK), and admits $5.00", async () => {
    const directInsert = (
      mirrorMaxUsdcPerTrade: string,
      sizingPolicyKind: string,
    ) =>
      withTenantScope(getAppDb(), userActor(toUserId(agent.userId)), async (tx) =>
        tx
          .insert(polyCopyTradeTargets)
          .values({
            billingAccountId: ownerA.billingAccountId,
            createdByUserId: ownerA.userId,
            targetWallet: wallet(),
            mirrorMaxUsdcPerTrade,
            sizingPolicyKind,
            createdViaGrantId: agentWriteGrantA,
            agentLeaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .returning({ id: polyCopyTradeTargets.id }),
      );
    // Valid control: exactly the ceiling, a bounded kind.
    expect(await directInsert("5.00", "min_bet")).toHaveLength(1);
    await expect(directInsert("6.00", "min_bet")).rejects.toThrow();
    await expect(directInsert("1.00", "mirror_fill_exact")).rejects.toThrow();
    await expect(directInsert("1.00", "position_gap")).rejects.toThrow();
  });

  it("refuses every sizing kind the ceiling does not bound (400) on both routes, beside each allowed kind", async () => {
    for (const kind of ["auto", "min_bet", "target_percentile_scaled"]) {
      const allowed = await apply(agent.userId, {
        billing_account_id: ownerA.billingAccountId,
        target_wallet: wallet(),
        action: "set",
        sizing_policy_kind: kind,
        mirror_max_usdc_per_trade: 1,
      });
      expect([kind, allowed.status]).toEqual([kind, 200]);
    }
    const mine = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      sizing_policy_kind: "min_bet",
      mirror_max_usdc_per_trade: 1,
    });
    expect(mine.status).toBe(200);
    for (const kind of ["mirror_fill_exact", "position_gap"]) {
      const created = await apply(agent.userId, {
        billing_account_id: ownerA.billingAccountId,
        target_wallet: wallet(),
        action: "set",
        sizing_policy_kind: kind,
        mirror_max_usdc_per_trade: 1,
      });
      expect([kind, created.status, created.body.code]).toEqual([
        kind,
        400,
        "sizing_kind_not_allowed",
      ]);
      const viaOld = await patchOld(agent.userId, mine.body.target.target_id, {
        sizing_policy_kind: kind,
        expected_mirror_activated_at: mine.body.target.mirror_activated_at,
        mirror_filter_percentile: 75,
        mirror_max_usdc_per_trade: 1,
        mirror_capital_budget_usdc: 1,
      });
      expect([kind, viaOld.status, viaOld.body.code]).toEqual([
        kind,
        400,
        "sizing_kind_not_allowed",
      ]);
    }
    expect((await targetRow(mine.body.target.target_id))?.sizingPolicyKind).toBe(
      "min_bet",
    );
  });

  it("lets the owner take over an agent row (lease and grant cleared) and retire one past its lease on create", async () => {
    const created = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 1,
    });
    expect(created.status).toBe(200);
    const owner = await patchOld(ownerA.userId, created.body.target.target_id, {
      sizing_policy_kind: "min_bet",
      expected_mirror_activated_at: created.body.target.mirror_activated_at,
      mirror_filter_percentile: 75,
      mirror_max_usdc_per_trade: 1,
    });
    expect(owner.status).toBe(200);
    const takenOver = await targetRow(created.body.target.target_id);
    expect(takenOver?.createdViaGrantId).toBeNull();
    expect(takenOver?.agentLeaseExpiresAt).toBeNull();

    // An agent row past its lease: the owner's legacy create retires it and adds its own row.
    const expiredWallet = wallet();
    const expired = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: expiredWallet,
      action: "set",
      mirror_max_usdc_per_trade: 1,
    });
    expect(expired.status).toBe(200);
    await getSeedDb()
      .update(polyCopyTradeTargets)
      .set({ agentLeaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(polyCopyTradeTargets.id, expired.body.target.target_id));
    as(ownerA.userId);
    const recreated = await createTargetRoute(
      json(
        { target_wallet: expiredWallet },
        "POST",
        "http://localhost:3000/api/v1/poly/copy-trade/targets",
      ),
    );
    expect(recreated.status).toBe(201);
    const recreatedBody = (await recreated.json()) as ResponseBody;
    expect(recreatedBody.target.target_id).not.toBe(expired.body.target.target_id);
    expect((await targetRow(expired.body.target.target_id))?.disabledAt).not.toBeNull();
    const fresh = await targetRow(recreatedBody.target.target_id);
    expect(fresh?.createdViaGrantId).toBeNull();
    expect(fresh?.agentLeaseExpiresAt).toBeNull();
  });

  it("serializes the active-target cap: a create that waits on a concurrent fifth create is refused, leaving exactly five", async () => {
    for (let n = 0; n < 4; n += 1) {
      const created = await apply(agent.userId, {
        billing_account_id: ownerA.billingAccountId,
        target_wallet: wallet(),
        action: "set",
        mirror_max_usdc_per_trade: 1,
      });
      expect(created.status).toBe(200);
    }
    const accountId = ownerA.billingAccountId;
    const activeAgentTargets = sql`
      SELECT count(*)::int AS n FROM poly_copy_trade_targets
      WHERE billing_account_id = ${accountId} AND disabled_at IS NULL
        AND created_via_grant_id IS NOT NULL AND agent_lease_expires_at > now()`;
    const countOf = (result: unknown) =>
      Number(
        (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows)
          .map((row) => (row as { n: number }).n)[0] ?? 0,
      );

    // The competing writer is a second connection that holds the account's cap lock and has inserted the fifth agent target, uncommitted.
    // The request must wait on that lock and count again after it: without the lock it would count four and insert a sixth (200).
    // One request in flight, not two, so the proof needs neither a two-connection app pool nor concurrent route imports in the harness.
    let request: Promise<{ status: number; code?: unknown } | { error: unknown }> | undefined;
    let settled = false;
    await getSeedDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${accountId}))`);
      await tx.insert(polyCopyTradeTargets).values({
        billingAccountId: accountId,
        createdByUserId: ownerA.userId,
        targetWallet: wallet(),
        mirrorMaxUsdcPerTrade: "1.00",
        createdViaGrantId: agentWriteGrantA,
        agentLeaseExpiresAt: new Date(Date.now() + 3_600_000),
      });
      as(agent.userId);
      request = applyCopySetupRoute(
        json(
          {
            billing_account_id: accountId,
            target_wallet: wallet(),
            action: "set",
            mirror_max_usdc_per_trade: 1,
          },
          "POST",
          "http://localhost:3000/api/v1/poly/account/copy-setup",
        ),
      ).then(
        async (res) => ({ status: res.status, code: ((await res.json()) as ResponseBody).code }),
        (error: unknown) => ({ error }),
      );
      void request.finally(() => {
        settled = true;
      });
      // Wait until the request is blocked on this exact advisory key (int8 key: low 32 bits in objid, objsubid 1).
      for (let attempt = 0; ; attempt += 1) {
        const waiting = countOf(
          await tx.execute(sql`
            SELECT count(*)::int AS n FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
              AND objid::text::bigint = (hashtext(${accountId})::bigint & 4294967295)`),
        );
        if (waiting === 1) break;
        if (settled) throw new Error(`request finished before waiting on the cap lock: ${JSON.stringify(await request)}`);
        if (attempt >= 200) throw new Error("request never waited on the cap lock");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    });

    expect(await request).toEqual({ status: 409, code: "active_target_limit" });
    expect(countOf(await getSeedDb().execute(activeAgentTargets))).toBe(5);
  });

  it("gives a granted bearer the same outcome on the old PATCH and DELETE routes as on the new route", async () => {
    const make = async () => {
      const created = await apply(agent.userId, {
        billing_account_id: ownerA.billingAccountId,
        target_wallet: wallet(),
        action: "set",
        sizing_policy_kind: "min_bet",
        mirror_max_usdc_per_trade: 1,
      });
      expect(created.status).toBe(200);
      return created.body as {
        target: { target_id: string; target_wallet: string; mirror_activated_at: string };
      };
    };
    const oldT = await make();
    const newT = await make();
    const policy = (revision: string, max: number) => ({
      sizing_policy_kind: "min_bet",
      expected_mirror_activated_at: revision,
      mirror_filter_percentile: 70,
      mirror_max_usdc_per_trade: max,
    });
    const viaNew = (
      target: typeof newT.target,
      body: Record<string, unknown>,
    ) =>
      apply(agent.userId, {
        ...body,
        billing_account_id: ownerA.billingAccountId,
        target_wallet: target.target_wallet,
        action: "set",
      });

    // Above the ceiling: 400 on both.
    const oldOver = await patchOld(
      agent.userId,
      oldT.target.target_id,
      policy(oldT.target.mirror_activated_at, 6),
    );
    const newOver = await viaNew(
      newT.target,
      policy(newT.target.mirror_activated_at, 6),
    );
    expect([oldOver.status, oldOver.body.code]).toEqual([400, "ceiling_exceeded"]);
    expect([newOver.status, newOver.body.code]).toEqual([400, "ceiling_exceeded"]);

    // Stale revision: 409 on both.
    const oldStale = await patchOld(
      agent.userId,
      oldT.target.target_id,
      policy("2020-01-01T00:00:00.000Z", 2),
    );
    const newStale = await viaNew(
      newT.target,
      policy("2020-01-01T00:00:00.000Z", 2),
    );
    expect([oldStale.status, oldStale.body.code]).toEqual([409, "stale_target_policy"]);
    expect([newStale.status, newStale.body.code]).toEqual([409, "stale_target_policy"]);

    // Outside candidate-a: the same 404 on both.
    envState.deployEnvironment = "preview";
    try {
      const oldEnv = await patchOld(
        agent.userId,
        oldT.target.target_id,
        policy(oldT.target.mirror_activated_at, 2),
      );
      const newEnv = await viaNew(
        newT.target,
        policy(newT.target.mirror_activated_at, 2),
      );
      expect([oldEnv.status, oldEnv.body]).toEqual([404, NOT_FOUND]);
      expect([newEnv.status, newEnv.body]).toEqual([404, NOT_FOUND]);
    } finally {
      envState.deployEnvironment = "candidate-a";
    }

    // Valid change: 200 on both, each audited with its `before`, the lease refreshed.
    const oldOk = await patchOld(
      agent.userId,
      oldT.target.target_id,
      policy(oldT.target.mirror_activated_at, 2),
    );
    const newOk = await viaNew(
      newT.target,
      policy(newT.target.mirror_activated_at, 2),
    );
    expect(oldOk.status).toBe(200);
    expect(newOk.status).toBe(200);
    expect(oldOk.body.target.mirror_max_usdc_per_trade).toBe(2);
    expect(newOk.body.target.mirror_max_usdc_per_trade).toBe(2);
    for (const target of [oldT, newT]) {
      const updates = (await auditFor(target.target.target_id)).filter(
        (row) => row.outcome === "updated",
      );
      expect(updates).toHaveLength(1);
      expect(updates[0]?.before).not.toBeNull();
    }

    // Disable: 200 on both, audited.
    const oldDelete = await deleteOld(agent.userId, oldT.target.target_id);
    const newDisable = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: newT.target.target_wallet,
      action: "disable",
    });
    expect([oldDelete.status, oldDelete.body]).toEqual([200, { deleted: true }]);
    expect(newDisable.status).toBe(200);
    expect(newDisable.body.outcome).toBe("disabled");
    for (const target of [oldT, newT]) {
      expect((await targetRow(target.target.target_id))?.disabledAt).not.toBeNull();
      expect(
        (await auditFor(target.target.target_id)).map((row) => row.outcome),
      ).toContain("disabled");
    }

    // The old create fails closed when a delegate (it owns one account and holds a grant on another) names no account...
    as(agent.userId);
    const oldCreate = await createTargetRoute(
      json(
        { target_wallet: wallet() },
        "POST",
        "http://localhost:3000/api/v1/poly/copy-trade/targets",
      ),
    );
    expect(oldCreate.status).toBe(400);
    // ...and, naming it, gets the same guarded, leased, audited create as the new route (SAME_DOOR).
    as(agent.userId);
    const namedCreate = await createTargetRoute(
      json(
        { target_wallet: wallet(), billing_account_id: ownerA.billingAccountId },
        "POST",
        "http://localhost:3000/api/v1/poly/copy-trade/targets",
      ),
    );
    expect(namedCreate.status).toBe(201);
    const namedBody = (await namedCreate.json()) as ResponseBody;
    const namedRow = await targetRow(namedBody.target.target_id);
    expect(namedRow?.createdViaGrantId).toBe(agentWriteGrantA);
    expect(namedRow?.agentLeaseExpiresAt).not.toBeNull();
    expect(await auditFor(namedBody.target.target_id)).toHaveLength(1);
    as(agent.userId);
    const namedOther = await createTargetRoute(
      json(
        { target_wallet: wallet(), billing_account_id: ownerB.billingAccountId },
        "POST",
        "http://localhost:3000/api/v1/poly/copy-trade/targets",
      ),
    );
    expect([namedOther.status, await namedOther.json()]).toEqual([404, NOT_FOUND]);
  });

  it("holds at most 5 active agent targets per account (409 on the sixth)", async () => {
    for (let n = 0; n < 5; n += 1) {
      const created = await apply(agent.userId, {
        billing_account_id: ownerA.billingAccountId,
        target_wallet: wallet(),
        action: "set",
        mirror_max_usdc_per_trade: 1,
      });
      expect(created.status).toBe(200);
    }
    const sixth = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 1,
    });
    expect(sixth.status).toBe(409);
    expect(sixth.body.code).toBe("active_target_limit");
  });

  it("behaves the same on a paper tenant", async () => {
    const created = await apply(paperAgent.userId, {
      billing_account_id: ownerP.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 2,
    });
    expect(created.status).toBe(200);
    expect(created.body.outcome).toBe("created");
    const over = await apply(paperAgent.userId, {
      billing_account_id: ownerP.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 6,
    });
    expect(over.status).toBe(400);
    const updated = await apply(paperAgent.userId, {
      billing_account_id: ownerP.billingAccountId,
      target_wallet: created.body.target.target_wallet,
      action: "set",
      mirror_max_usdc_per_trade: 3,
      expected_mirror_activated_at: created.body.target.mirror_activated_at,
    });
    expect([updated.status, updated.body.outcome]).toEqual([200, "updated"]);
    const disabled = await deleteOld(paperAgent.userId, created.body.target.target_id);
    expect([disabled.status, disabled.body]).toEqual([200, { deleted: true }]);
    expect(
      (await auditFor(created.body.target.target_id)).map((row) => row.outcome).sort(),
    ).toEqual(["created", "disabled", "updated"]);
  });

  it("keeps the audit append-only: UPDATE and DELETE raise even for the service role", async () => {
    const [row] = await getSeedDb()
      .select({ id: polyCopySetupAudit.id })
      .from(polyCopySetupAudit)
      .where(
        and(
          eq(polyCopySetupAudit.billingAccountId, ownerA.billingAccountId),
          eq(polyCopySetupAudit.principalUserId, agent.userId),
        ),
      )
      .limit(1);
    expect(row).toBeDefined();
    if (!row) return;
    await expect(
      getSeedDb()
        .update(polyCopySetupAudit)
        .set({ outcome: "updated" })
        .where(eq(polyCopySetupAudit.id, row.id)),
    ).rejects.toThrow();
    await expect(
      getSeedDb()
        .delete(polyCopySetupAudit)
        .where(eq(polyCopySetupAudit.id, row.id)),
    ).rejects.toThrow();
    await expect(
      getSeedDb().execute(sql`TRUNCATE poly_copy_setup_audit`),
    ).rejects.toThrow();
    await expect(
      getAppDb().execute(sql`TRUNCATE poly_copy_setup_audit`),
    ).rejects.toThrow();
  });

  it("grants the app role INSERT and SELECT on the audit and nobody UPDATE, DELETE or TRUNCATE", async () => {
    const privileges = sql`
      SELECT has_table_privilege(current_user, 'poly_copy_setup_audit', 'INSERT') AS can_insert,
             has_table_privilege(current_user, 'poly_copy_setup_audit', 'SELECT') AS can_select,
             has_table_privilege(current_user, 'poly_copy_setup_audit', 'UPDATE') AS can_update,
             has_table_privilege(current_user, 'poly_copy_setup_audit', 'DELETE') AS can_delete,
             has_table_privilege(current_user, 'poly_copy_setup_audit', 'TRUNCATE') AS can_truncate`;
    const rowsOf = (result: unknown) =>
      (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Array<
        Record<string, boolean>
      >;
    const [app] = rowsOf(await getAppDb().execute(privileges));
    expect(app).toEqual({
      can_insert: true,
      can_select: true,
      can_update: false,
      can_delete: false,
      can_truncate: false,
    });
    const [service] = rowsOf(await getSeedDb().execute(privileges));
    expect(service).toMatchObject({
      can_update: false,
      can_delete: false,
      can_truncate: false,
    });
  });
});
