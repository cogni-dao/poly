// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/copy-setup-write-capability.int.test`
 * Purpose: Prove story.5037 capability A at its public seams, on real Postgres: `POST /api/v1/poly/account/copy-setup` and the owner's
 *   legacy target routes reach ONE handler, and `poly.account:write` means exactly "change the account's settings the same as the owner
 *   can": the grant is the only check, and every agent change is recorded in the append-only audit.
 * Scope: Route handlers called in-process with a mocked principal resolver (a session and a bearer are the same principal id to the
 *   route), the real app-role RLS connection, migration 0109's policies and audit table. Three tenants, several agent principals.
 * Invariants:
 *   - FAIL_CLOSED_NON_DISCLOSING: no grant, revoked, expired, wrong scope and wrong account return the SAME 404 body. Each refusal
 *     sits beside a valid control in the same test, so a policy that refuses everyone cannot pass.
 *   - SAME_AS_OWNER: a granted agent sets any sizing kind and amount the owner may, and changes owner-created targets.
 *   - TENANT_ISOLATION: a grant on one account opens nothing on another, at the route and at row-level security.
 *   - ONE_DOOR: a granted bearer gets the same outcome on the old PATCH and DELETE routes as on the new route.
 *   - STALE_409, IDEMPOTENCY_409, AUDIT_APPEND_ONLY, PAPER_IS_A_TENANT.
 * Side-effects: IO (testcontainers Postgres)
 * Links: story.5037, task.1791071047, migrations/0109_copy_setup_write_capability.sql,
 *   https://poly.cognidao.org/knowledge/copy-setup-write-capability
 * @internal
 */

import { randomUUID } from "node:crypto";
import {
  polyCopySetupAudit,
  polyCopyTargetConditionBaseline,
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
import { and, eq, inArray, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
import { targetIdFromWallet } from "@/features/copy-trade/target-id";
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

  let agentWriteGrantA = "";

  /** A fresh owner-created target on an account, so no test depends on another test's changes to a shared row. */
  async function ownerTarget(owner: Tenant) {
    const [row] = await getSeedDb()
      .insert(polyCopyTradeTargets)
      .values({
        billingAccountId: owner.billingAccountId,
        createdByUserId: owner.userId,
        targetWallet: wallet(),
        mirrorFilterPercentile: 80,
        mirrorMaxUsdcPerTrade: "9.00",
      })
      .returning({
        id: polyCopyTradeTargets.id,
        targetWallet: polyCopyTradeTargets.targetWallet,
        mirrorActivatedAt: polyCopyTradeTargets.mirrorActivatedAt,
      });
    if (!row) throw new Error("owner target insert returned no row");
    return {
      id: row.id,
      wallet: row.targetWallet,
      revision: row.mirrorActivatedAt.toISOString(),
    };
  }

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
  });

  afterAll(async () => {
    const seedDb = getSeedDb();
    const accounts = [
      ownerA.billingAccountId,
      ownerB.billingAccountId,
      ownerP.billingAccountId,
      agentOwnAccount,
    ];
    // `poly_copy_setup_audit` is append-only by design (its trigger refuses DELETE); its rows stay in the disposable test database.
    await seedDb
      .delete(polyCopyTargetConditionBaseline)
      .where(inArray(polyCopyTargetConditionBaseline.billingAccountId, accounts));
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

  it("lets a granted agent set any sizing kind and amount the owner may, audited, on a row that stays the owner's (the valid control)", async () => {
    const targetWallet = wallet();
    // mirror_fill_exact at $25 per trade: above the wallet grant's $20 per-order cap, which binds each ORDER (authorizeIntent), not the setting.
    const created = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: targetWallet,
      action: "set",
      sizing_policy_kind: "mirror_fill_exact",
      mirror_max_usdc_per_trade: 25,
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({
      action: "set",
      outcome: "created",
      replayed: false,
      target: {
        target_wallet: targetWallet,
        mirror_max_usdc_per_trade: 25,
        sizing_policy_kind: "mirror_fill_exact",
      },
    });
    expect(created.body).not.toHaveProperty("agent_lease_expires_at");
    expect(created.body).not.toHaveProperty("created_via_grant_id");

    const row = await targetRow(created.body.target.target_id);
    // The row belongs to the account owner; the agent is recorded only in the audit.
    expect(row?.createdByUserId).toBe(ownerA.userId);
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

    // The owner gets the same answer for the same request, and no audit row (the audit records delegated changes).
    const owner = await apply(ownerA.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      sizing_policy_kind: "mirror_fill_exact",
      mirror_max_usdc_per_trade: 25,
    });
    expect([owner.status, owner.body.outcome]).toEqual([200, "created"]);
    expect(await auditFor(owner.body.target.target_id)).toHaveLength(0);
  });

  it("refuses no grant, revoked, expired, wrong scope and wrong account with the same 404, beside a valid control", async () => {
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

  it("lets a granted agent change and disable an owner-created target on both routes, clearing its baselines like the owner", async () => {
    const human = await ownerTarget(ownerA);
    await getSeedDb().insert(polyCopyTargetConditionBaseline).values({
      billingAccountId: ownerA.billingAccountId,
      targetId: targetIdFromWallet(human.wallet as `0x${string}`),
      conditionId: `0x${"ab".repeat(32)}`,
      baselineTargetPositionUsdc: "10.00",
      capturedAtFillId: `data-api:${randomUUID()}`,
    });

    const changed = await patchOld(agent.userId, human.id, {
      sizing_policy_kind: "target_percentile_scaled",
      expected_mirror_activated_at: human.revision,
      mirror_filter_percentile: 85,
      mirror_max_usdc_per_trade: 12,
    });
    expect(changed.status).toBe(200);
    expect(changed.body.target).toMatchObject({
      target_id: human.id,
      mirror_filter_percentile: 85,
      mirror_max_usdc_per_trade: 12,
    });
    const after = await targetRow(human.id);
    expect(after?.createdByUserId).toBe(ownerA.userId);
    // The position-gap baseline of the previous activation is gone, exactly as when the owner saves.
    const baselines = await getSeedDb()
      .select({ id: polyCopyTargetConditionBaseline.conditionId })
      .from(polyCopyTargetConditionBaseline)
      .where(eq(polyCopyTargetConditionBaseline.billingAccountId, ownerA.billingAccountId));
    expect(baselines).toHaveLength(0);
    const [change] = (await auditFor(human.id)).filter((row) => row.outcome === "updated");
    expect(change?.before).toMatchObject({ mirror_filter_percentile: 80, mirror_max_usdc_per_trade: 9 });

    // The same wallet in other letter case is the same row: no second row, the change needs the revision like any change.
    const upper = `0x${human.wallet.slice(2).toUpperCase()}`;
    const caseless = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: upper,
      action: "set",
      mirror_max_usdc_per_trade: 1,
    });
    expect([caseless.status, caseless.body.code]).toEqual([409, "revision_required"]);

    const disabled = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: human.wallet,
      action: "disable",
    });
    expect([disabled.status, disabled.body.outcome]).toEqual([200, "disabled"]);
    expect((await targetRow(human.id))?.disabledAt).not.toBeNull();
  });

  it("keeps two tenants apart: a grant on B opens no route and no row on A, beside the valid A grant", async () => {
    const targetA = await ownerTarget(ownerA);

    // Routes: agentOnB holds both scopes on B, none on A.
    const viaOldPatch = await patchOld(agentOnB.userId, targetA.id, {
      sizing_policy_kind: "min_bet",
      expected_mirror_activated_at: targetA.revision,
      mirror_filter_percentile: 70,
      mirror_max_usdc_per_trade: 1,
    });
    const viaOldDelete = await deleteOld(agentOnB.userId, targetA.id);
    const viaNew = await apply(agentOnB.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: targetA.wallet,
      action: "disable",
    });
    for (const refusal of [viaOldPatch, viaOldDelete, viaNew]) {
      expect(refusal.status).toBe(404);
    }
    expect(viaNew.body).toEqual(NOT_FOUND);

    // Row-level security under the app check: neither the B agent nor a read-only agent on A can touch A's row or add one.
    const directUpdate = (who: string) =>
      withTenantScope(getAppDb(), userActor(toUserId(who)), async (tx) =>
        tx
          .update(polyCopyTradeTargets)
          .set({ mirrorFilterPercentile: 51 })
          .where(eq(polyCopyTradeTargets.id, targetA.id))
          .returning({ id: polyCopyTradeTargets.id }),
      );
    const directInsert = (who: string) =>
      withTenantScope(getAppDb(), userActor(toUserId(who)), async (tx) =>
        tx
          .insert(polyCopyTradeTargets)
          .values({
            billingAccountId: ownerA.billingAccountId,
            createdByUserId: ownerA.userId,
            targetWallet: wallet(),
            mirrorMaxUsdcPerTrade: "1.00",
          })
          .returning({ id: polyCopyTradeTargets.id }),
      );
    expect(await directUpdate(agentOnB.userId)).toHaveLength(0);
    expect(await directUpdate(readOnlyAgent.userId)).toHaveLength(0);
    await expect(directInsert(agentOnB.userId)).rejects.toThrow();
    await expect(directInsert(readOnlyAgent.userId)).rejects.toThrow();
    expect((await targetRow(targetA.id))?.mirrorFilterPercentile).toBe(80);

    // Valid control: the A agent passes the same RLS for the same statements.
    expect(await directUpdate(agent.userId)).toHaveLength(1);
    expect(await directInsert(agent.userId)).toHaveLength(1);
    // A delegated row is always the owner's row: an agent cannot write one attributed to itself.
    await expect(
      withTenantScope(getAppDb(), userActor(toUserId(agent.userId)), async (tx) =>
        tx.insert(polyCopyTradeTargets).values({
          billingAccountId: ownerA.billingAccountId,
          createdByUserId: agent.userId,
          targetWallet: wallet(),
          mirrorMaxUsdcPerTrade: "1.00",
        }),
      ),
    ).rejects.toThrow();
  });

  it("refuses a stale revision with 409 and records the row before each change", async () => {
    const targetWallet = wallet();
    const created = await apply(agent.userId, {
      billing_account_id: ownerA.billingAccountId,
      target_wallet: targetWallet,
      action: "set",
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
      expected_mirror_activated_at: created.body.target.mirror_activated_at,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.outcome).toBe("updated");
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
      sizing_policy_kind: "mirror_fill_exact",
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

    // Valid change (any kind, any amount): 200 on both, each audited with its `before`.
    const oldOk = await patchOld(
      agent.userId,
      oldT.target.target_id,
      policy(oldT.target.mirror_activated_at, 30),
    );
    const newOk = await viaNew(
      newT.target,
      policy(newT.target.mirror_activated_at, 30),
    );
    expect(oldOk.status).toBe(200);
    expect(newOk.status).toBe(200);
    expect(oldOk.body.target).toMatchObject({ mirror_max_usdc_per_trade: 30, sizing_policy_kind: "mirror_fill_exact" });
    expect(newOk.body.target).toMatchObject({ mirror_max_usdc_per_trade: 30, sizing_policy_kind: "mirror_fill_exact" });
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
    // ...and, naming it, gets the same audited create as the new route (SAME_DOOR).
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
    expect(namedRow?.createdByUserId).toBe(ownerA.userId);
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

  it("behaves the same on a paper tenant", async () => {
    const created = await apply(paperAgent.userId, {
      billing_account_id: ownerP.billingAccountId,
      target_wallet: wallet(),
      action: "set",
      mirror_max_usdc_per_trade: 2,
    });
    expect(created.status).toBe(200);
    expect(created.body.outcome).toBe("created");
    const updated = await apply(paperAgent.userId, {
      billing_account_id: ownerP.billingAccountId,
      target_wallet: created.body.target.target_wallet,
      action: "set",
      mirror_max_usdc_per_trade: 30,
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
	it("isolates maker controls for owners and delegated scopes", async () => {
		const id = "poly.market-maker.two-sided";
		const environment = `fixture-${randomUUID()}`;
		await getSeedDb().execute(
			sql`insert into poly_algorithm_controls (billing_account_id, environment, algorithm_id, desired_enabled, revision, config, risk_start) values (${ownerA.billingAccountId}, ${environment}, ${id}, 1, 1, '{}'::jsonb, now()), (${ownerB.billingAccountId}, ${environment}, ${id}, 1, 1, '{}'::jsonb, now())`,
		);
		try {
			const read = (userId: string) =>
				withTenantScope(getAppDb(), userActor(toUserId(userId)), (tx) =>
					tx.execute(
						sql`select billing_account_id from poly_algorithm_controls where environment=${environment} order by billing_account_id`,
					),
				);
			const ownerRows = await read(ownerA.userId);
			const agentRows = await read(agent.userId);
			const strangerRows = await read(stranger.userId);
			expect(ownerRows).toHaveLength(1);
			expect(agentRows).toHaveLength(1);
			expect(strangerRows).toHaveLength(0);
			expect(
				(ownerRows[0] as { billing_account_id: string }).billing_account_id,
			).toBe(ownerA.billingAccountId);
			expect(
				(agentRows[0] as { billing_account_id: string }).billing_account_id,
			).toBe(ownerA.billingAccountId);
			const changed = await withTenantScope(
				getAppDb(),
				userActor(toUserId(agent.userId)),
				(tx) =>
					tx.execute(
						sql`update poly_algorithm_controls set desired_enabled=0 where billing_account_id=${ownerB.billingAccountId} and environment=${environment} returning billing_account_id`,
					),
			);
			expect(changed).toHaveLength(0);
		} finally {
			await getSeedDb().execute(
				sql`delete from poly_algorithm_controls where environment=${environment}`,
			);
		}
	});
});
