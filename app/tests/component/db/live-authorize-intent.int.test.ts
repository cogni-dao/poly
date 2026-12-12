// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/live-authorize-intent.int.test`
 * Purpose: Prove the bug.5129 one-statement LIVE `authorizeIntent` against real
 *   Postgres. It is the money gate for every live order. It replaces five serial reads
 *   with one statement: the connection joined to its latest non-revoked grant, plus the
 *   24 h spend and 1 h fill-count windows as scalar subqueries. These tests pin what a
 *   fake cannot: the grant pick through the LEFT JOIN, the `mode = 'live'` and
 *   in-flight-status filters inside the cap subqueries, the null left-joined grant, and
 *   the strict cap boundaries.
 * Scope: Real Postgres via testcontainers (component lane). Service-role client, as in
 *   production. No Privy network (the viem account wrap makes no call), no CLOB.
 * Invariants:
 *   - Deny order: no_connection → trading_not_ready → no_active_grant → grant_expired →
 *     scope_missing → cap_exceeded_per_order → cap_exceeded_daily →
 *     cap_exceeded_hourly_fills (poly-tenant-wallet-authorization).
 *   - LATEST_LIVE_GRANT: the newest NON-revoked grant of the active LIVE connection;
 *     a newer revoked grant, and a newer grant on the tenant's paper connection, are
 *     never picked.
 *   - CAPS_COUNT_ONLY_THEIR_OWN_MODE: paper rows never consume live caps.
 *   - INTENT_BASED_CAPS: daily denies only when spent + intent > cap (strict);
 *     hourly denies when fills_last_hour >= cap.
 * Side-effects: IO (testcontainers Postgres)
 * Links: src/adapters/server/wallet/privy-poly-trader-wallet.adapter.ts, work/items/bug.5129
 * @internal
 */

import { randomUUID } from "node:crypto";
import { aeadEncrypt } from "@cogni/node-shared/crypto/aead";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PrivyPolyTraderWalletAdapter } from "@/adapters/server/wallet/privy-poly-trader-wallet.adapter";
import {
  billingAccounts,
  polyCopyTradeFills,
  polyWalletConnections,
  polyWalletGrants,
  users,
} from "@/shared/db/schema";

const KEY = Buffer.alloc(32, 7);
const KEY_ID = "test-key-id";
const FUNDER = "0x2222222222222222222222222222222222222222";
const MAX_UINT256 =
  "115792089237316195423570985008687907853269984665640564039457584007913129639935";
const HOUR_MS = 60 * 60 * 1000;

function address(): `0x${string}` {
  const hex = `${randomUUID()}${randomUUID()}`.replace(/-/g, "");
  return `0x${hex.slice(0, 40)}` as `0x${string}`;
}

function verifiedAllowanceState() {
  return {
    kind: "polymarket_pusd_buy_allowances_v1",
    chainId: 137,
    funderAddress: FUNDER,
    tokenAddress: "0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB",
    verifiedAt: "2026-12-01T00:00:00.000Z",
    spenders: [
      "0xE111180000d2663C0091e4f400237545B87B996B",
      "0xe2222d279d744050d28e00520010520000310F59",
      "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296",
    ].map((spender) => ({ address: spender, allowanceAtomic: MAX_UINT256 })),
  };
}

type GrantSeed = {
  createdAt: Date;
  revoked?: boolean;
  expiresAt?: Date | null;
  scopes?: string[];
  perOrder?: string;
  daily?: string;
  hourly?: number;
};
type FillSeed = {
  sizeUsdc: number;
  mode: "live" | "paper";
  status: "pending" | "open" | "filled" | "partial" | "canceled" | "error";
  ageMs: number;
};

/** One isolated tenant per scenario. Returns its billing account id and grant ids by label. */
async function seedTenant(opts: {
  live?: { ready?: boolean } | null;
  liveGrants?: Record<string, GrantSeed>;
  paperGrant?: GrantSeed;
  fills?: FillSeed[];
}) {
  const db = getSeedDb();
  const userId = randomUUID();
  const billingAccountId = randomUUID();
  await db.insert(users).values({ id: userId, walletAddress: address() });
  await db
    .insert(billingAccounts)
    .values({ id: billingAccountId, ownerUserId: userId, balanceCredits: 0n });

  const grantIds: Record<string, string> = {};
  const insertGrant = async (connectionId: string, grant: GrantSeed) => {
    const [row] = await db
      .insert(polyWalletGrants)
      .values({
        billingAccountId,
        walletConnectionId: connectionId,
        createdByUserId: userId,
        scopes: grant.scopes ?? ["poly:trade:buy", "poly:trade:sell"],
        perOrderUsdcCap: grant.perOrder ?? "5.00",
        dailyUsdcCap: grant.daily ?? "10.00",
        hourlyFillsCap: grant.hourly ?? 3,
        expiresAt: grant.expiresAt ?? null,
        createdAt: grant.createdAt,
        revokedAt: grant.revoked ? new Date() : null,
      })
      .returning({ id: polyWalletGrants.id });
    return row?.id ?? "";
  };

  if (opts.live !== null) {
    const connectionId = randomUUID();
    await db.insert(polyWalletConnections).values({
      id: connectionId,
      billingAccountId,
      createdByUserId: userId,
      kind: "privy_live",
      privyWalletId: `privy-${randomUUID()}`,
      address: address(),
      funderAddress: FUNDER,
      clobApiKeyCiphertext: aeadEncrypt(
        JSON.stringify({ key: "k", secret: "s", passphrase: "p" }),
        {
          billing_account_id: billingAccountId,
          connection_id: connectionId,
          provider: "polymarket_clob",
        },
        KEY
      ),
      encryptionKeyId: KEY_ID,
      custodialConsentAcceptedAt: new Date("2026-10-01T00:00:00.000Z"),
      custodialConsentActorKind: "user",
      custodialConsentActorId: userId,
      tradingApprovalsReadyAt:
        opts.live?.ready === false ? null : new Date("2026-10-01T00:00:00.000Z"),
      allowanceState: verifiedAllowanceState(),
    });
    for (const [label, grant] of Object.entries(opts.liveGrants ?? {})) {
      grantIds[label] = await insertGrant(connectionId, grant);
    }
  }

  if (opts.paperGrant) {
    const paperAddress = address();
    const [paper] = await db
      .insert(polyWalletConnections)
      .values({
        billingAccountId,
        createdByUserId: userId,
        kind: "paper",
        address: paperAddress,
        funderAddress: paperAddress,
        paperSeedUsdc: "1000.00000000",
        custodialConsentAcceptedAt: new Date("2026-10-01T00:00:00.000Z"),
        custodialConsentActorKind: "user",
        custodialConsentActorId: userId,
        tradingApprovalsReadyAt: new Date("2026-10-01T00:00:00.000Z"),
      })
      .returning({ id: polyWalletConnections.id });
    grantIds.paper = await insertGrant(paper?.id ?? "", opts.paperGrant);
  }

  for (const fill of opts.fills ?? []) {
    const at = new Date(Date.now() - fill.ageMs);
    await db.insert(polyCopyTradeFills).values({
      billingAccountId,
      createdByUserId: userId,
      targetId: randomUUID(),
      fillId: randomUUID(),
      marketId: randomUUID(),
      observedAt: at,
      clientOrderId: randomUUID(),
      orderId: null,
      status: fill.status,
      positionLifecycle: null,
      mode: fill.mode,
      attributes: { size_usdc: fill.sizeUsdc, token_id: "101", placement: "limit" },
      createdAt: at,
      updatedAt: at,
    });
  }
  return { billingAccountId, grantIds };
}

function adapter() {
  const leaf = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return new PrivyPolyTraderWalletAdapter({
    privyClient: {} as never,
    privySigningKey: "test-authorization-key",
    serviceDb: getSeedDb(),
    hotPathDb: getSeedDb(),
    encryptionKey: KEY,
    encryptionKeyId: KEY_ID,
    clobCredsFactory: async () => {
      throw new Error("unused");
    },
    logger: { ...leaf, child: vi.fn(() => leaf) } as never,
  });
}

const buy = (usdcAmount: number) => ({
  side: "BUY" as const,
  usdcAmount,
  marketConditionId: "0xcondition",
});
const old = new Date("2026-11-01T00:00:00.000Z");
const newer = new Date("2026-11-02T00:00:00.000Z");

describe("one-statement live authorizeIntent (real Postgres, bug.5129)", () => {
  let wallet: PrivyPolyTraderWalletAdapter;
  beforeAll(() => {
    wallet = adapter();
  });

  it("authorizes a ready live wallet within its grant, binding the grant and connection", async () => {
    const t = await seedTenant({ liveGrants: { g: { createdAt: old } } });
    const result = await wallet.authorizeIntent(t.billingAccountId, buy(2));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.context.grantId).toBe(t.grantIds.g);
      expect(result.context.funderAddress).toBe(FUNDER);
    }
  });

  it("denies no_connection when the tenant has no live connection (a paper one does not count)", async () => {
    const t = await seedTenant({ live: null, paperGrant: { createdAt: old } });
    await expect(wallet.authorizeIntent(t.billingAccountId, buy(1))).resolves.toEqual({
      ok: false,
      reason: "no_connection",
    });
  });

  it("denies trading_not_ready before any grant decision", async () => {
    const t = await seedTenant({ live: { ready: false } });
    await expect(wallet.authorizeIntent(t.billingAccountId, buy(1))).resolves.toEqual({
      ok: false,
      reason: "trading_not_ready",
    });
  });

  it("denies no_active_grant when the LEFT JOIN finds no grant (null grant columns)", async () => {
    const t = await seedTenant({
      liveGrants: { revoked: { createdAt: newer, revoked: true } },
    });
    await expect(wallet.authorizeIntent(t.billingAccountId, buy(1))).resolves.toEqual({
      ok: false,
      reason: "no_active_grant",
    });
  });

  it("picks the newest NON-revoked live grant: never a newer revoked one, never the paper grant", async () => {
    const t = await seedTenant({
      liveGrants: {
        older: { createdAt: old, perOrder: "5.00" },
        newerRevoked: { createdAt: newer, revoked: true, perOrder: "1.00", daily: "1.00" },
      },
      paperGrant: { createdAt: new Date("2026-11-03T00:00:00.000Z"), perOrder: "1.00", daily: "1.00" },
    });
    const result = await wallet.authorizeIntent(t.billingAccountId, buy(3));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.context.grantId).toBe(t.grantIds.older);
  });

  it("picks the newest of two live grants", async () => {
    const t = await seedTenant({
      liveGrants: {
        older: { createdAt: old, perOrder: "5.00" },
        newest: { createdAt: newer, perOrder: "1.00", daily: "1.00" },
      },
    });
    await expect(wallet.authorizeIntent(t.billingAccountId, buy(3))).resolves.toEqual({
      ok: false,
      reason: "cap_exceeded_per_order",
    });
  });

  it("denies grant_expired and scope_missing in order", async () => {
    const expired = await seedTenant({
      liveGrants: { g: { createdAt: old, expiresAt: new Date(Date.now() - 1000) } },
    });
    await expect(wallet.authorizeIntent(expired.billingAccountId, buy(1))).resolves.toEqual({
      ok: false,
      reason: "grant_expired",
    });
    const sellOnly = await seedTenant({
      liveGrants: { g: { createdAt: old, scopes: ["poly:trade:sell"] } },
    });
    await expect(wallet.authorizeIntent(sellOnly.billingAccountId, buy(1))).resolves.toEqual({
      ok: false,
      reason: "scope_missing",
    });
  });

  it("holds the daily cap at the strict boundary, counting only live in-flight rows", async () => {
    // Live in-flight within 24 h: 4 + 3 = 7. Ignored: paper rows, canceled/error rows,
    // and a live row older than 24 h.
    const fills: FillSeed[] = [
      { sizeUsdc: 4, mode: "live", status: "filled", ageMs: 2 * HOUR_MS },
      { sizeUsdc: 3, mode: "live", status: "pending", ageMs: 5 * 60 * 1000 },
      { sizeUsdc: 9, mode: "paper", status: "filled", ageMs: 5 * 60 * 1000 },
      { sizeUsdc: 9, mode: "live", status: "canceled", ageMs: 5 * 60 * 1000 },
      { sizeUsdc: 9, mode: "live", status: "error", ageMs: 5 * 60 * 1000 },
      { sizeUsdc: 9, mode: "live", status: "filled", ageMs: 25 * HOUR_MS },
    ];
    const t = await seedTenant({
      liveGrants: { g: { createdAt: old, daily: "10.00", hourly: 100 } },
      fills,
    });
    // 7 + 3 = 10: not above the cap → allowed.
    expect((await wallet.authorizeIntent(t.billingAccountId, buy(3))).ok).toBe(true);
    // 7 + 3.01 > 10 → denied.
    await expect(wallet.authorizeIntent(t.billingAccountId, buy(3.01))).resolves.toEqual({
      ok: false,
      reason: "cap_exceeded_daily",
    });
  });

  it("holds the hourly fill cap at the boundary, counting only live in-flight rows of the last hour", async () => {
    const recent = (mode: "live" | "paper"): FillSeed => ({
      sizeUsdc: 0.1,
      mode,
      status: "open",
      ageMs: 10 * 60 * 1000,
    });
    const below = await seedTenant({
      liveGrants: { g: { createdAt: old, hourly: 3, daily: "50.00" } },
      fills: [
        recent("live"),
        recent("live"),
        recent("paper"),
        { sizeUsdc: 0.1, mode: "live", status: "open", ageMs: 2 * HOUR_MS },
      ],
    });
    // 2 live rows in the last hour < 3 → allowed.
    expect((await wallet.authorizeIntent(below.billingAccountId, buy(1))).ok).toBe(true);

    const at = await seedTenant({
      liveGrants: { g: { createdAt: old, hourly: 3, daily: "50.00" } },
      fills: [recent("live"), recent("live"), recent("live")],
    });
    // 3 >= 3 → denied.
    await expect(wallet.authorizeIntent(at.billingAccountId, buy(1))).resolves.toEqual({
      ok: false,
      reason: "cap_exceeded_hourly_fills",
    });
  });
});
