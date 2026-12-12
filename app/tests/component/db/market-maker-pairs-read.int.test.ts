// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Real-Postgres proof for the market-maker pair read (task.1791071065).
 *
 * Purpose: run the SQL of `poly.account.market-maker-pairs.v1` against real
 *   `poly_copy_trade_fills`, real RLS and the real grant, through
 *   `executeAccountRead` (the one executor).
 * Invariants proven:
 *   - ACCOUNT_IS_EXPLICIT: the owner and a delegate of account A read identical
 *     conditions; account B's rows never merge in; a stranger and a delegate
 *     naming account B get the non-disclosing denial.
 *   - REALIZED_SHARES_DECIDE: an `open` row and a `canceled` row that hold
 *     shares both count; a pending row without shares, a SELL row and another
 *     algorithm's row do not.
 *   - FEES_UNKNOWN_IS_NULL: a NULL-fee row makes its leg, condition and the
 *     summary `fees_usdc` null and counts in `fills_missing_fees`.
 *   - BOUNDED: `limit` conditions plus one probe; the oldest is dropped and
 *     `truncated` is true. Without `since` the window is the last 7 days.
 * Schema note: main's `poly_copy_trade_fills_algorithm_lineage_valid` CHECK
 *   does not list `poly.market-maker.two-sided` until migration 0113
 *   (task.1791071054) lands. While it is missing, `beforeAll` applies 0113's
 *   strict-superset widening to the test database and `afterAll` restores the
 *   original definition. Once 0113 is on main this branch is a no-op.
 * Side-effects: IO (testcontainers Postgres)
 */

import { randomUUID } from "node:crypto";
import { polyCopyTradeFills } from "@cogni/db-schema/copy-trade";
import {
  type PolyAccountMarketMakerPairsResponse,
  polyAccountReadMarketMakerPairsOperation,
} from "@cogni/poly-node-contracts";
import {
  deleteAccountGrants,
  seedAccountGrant,
} from "@tests/_fixtures/db/account-grants";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAppDb } from "@/adapters/server/db/client";
import {
  type AccountReadStatus,
  executeAccountRead,
  marketMakerPairsAccountReadHandler,
} from "@/features/capability-plane";
import { billingAccounts, users } from "@/shared/db/schema";

const MAKER = "poly.market-maker.two-sided";
const CONSTRAINT = "poly_copy_trade_fills_algorithm_lineage_valid";
const HASH = `sha256:${"c".repeat(64)}`;
const NOW = Date.now();
const MIN = 60_000;
const DAY = 86_400_000;

const OWNER_A = randomUUID();
const OWNER_B = randomUUID();
const DELEGATE = randomUUID();
const STRANGER = randomUUID();
const ACCOUNT_A = randomUUID();
const ACCOUNT_B = randomUUID();
const TARGET = randomUUID();
const tag = randomUUID().replaceAll("-", "");

const cond = (n: number) => `0x${tag}${String(n).repeat(32)}`.slice(0, 66);
const C1 = cond(1);
const C2 = cond(2);
const C3 = cond(3);
const tok = (n: number) => `${9_000_000 + n}`;

const hex40 = () => `0x${randomUUID().replaceAll("-", "")}${"0".repeat(8)}`;

let seq = 0;
function row(args: {
  account: string;
  owner: string;
  condition: string;
  token: string;
  status: string;
  price: number | null;
  shares: number | null;
  fees: number | null;
  minutesAgo: number;
  side?: "BUY" | "SELL";
  algorithm?: string;
}) {
  seq += 1;
  const fillId = `mm-${tag}-${seq}`;
  const algorithm = args.algorithm ?? MAKER;
  return {
    billingAccountId: args.account,
    createdByUserId: args.owner,
    targetId: TARGET,
    fillId,
    marketId: `prediction-market:polymarket:${args.condition}`,
    observedAt: new Date(NOW - args.minutesAgo * MIN),
    clientOrderId: `coid-${fillId}`,
    orderId: args.status === "pending" ? null : `order-${fillId}`,
    status: args.status,
    mode: "live",
    algorithmId: algorithm,
    algorithmVersionId: HASH,
    configHash: HASH,
    inputSnapshotId: HASH,
    assignmentId: `assignment-${tag}`,
    correlationId: `corr-${fillId}`,
    price: args.price === null ? null : String(args.price),
    shares: args.shares === null ? null : String(args.shares),
    feesUsdc: args.fees === null ? null : String(args.fees),
    attributes: {
      token_id: args.token,
      condition_id: args.condition,
      outcome: Number(args.token) % 2 === 1 ? "Yes" : "No",
      side: args.side ?? "BUY",
      limit_price: args.price ?? 0.5,
      size_usdc: 5,
    },
  };
}

const log = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  child() {
    return log;
  },
} as never;

async function read(
  principalId: string,
  input: Record<string, unknown>
): Promise<
  | { status: "ok"; data: PolyAccountMarketMakerPairsResponse }
  | { status: Exclude<AccountReadStatus, "ok"> }
> {
  const outcome = await executeAccountRead({
    db: getAppDb(),
    ctx: {
      log,
      reqId: randomUUID(),
      traceId: randomUUID(),
      routeId: "test.market_maker_pairs",
      clock: { now: () => new Date().toISOString() },
    },
    operation: polyAccountReadMarketMakerPairsOperation,
    principalId,
    rawInput: input,
    eventName: "feature.poly_account.market_maker_pairs.complete",
    handler: marketMakerPairsAccountReadHandler,
  });
  return outcome.status === "ok"
    ? { status: "ok", data: outcome.data }
    : { status: outcome.status };
}

let originalConstraint: string | null = null;

async function constraintDefinition(): Promise<string> {
  const result = (await getAppDb().execute(
    sql`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = ${CONSTRAINT}`
  )) as unknown as Array<{ def: string }> | { rows: Array<{ def: string }> };
  const rows = Array.isArray(result) ? result : result.rows;
  const def = rows[0]?.def;
  if (!def) throw new Error(`${CONSTRAINT} not found`);
  return def;
}

async function replaceConstraint(definition: string): Promise<void> {
  const check = definition.replace(/\s+NOT VALID\s*$/, "");
  await getAppDb().execute(
    sql.raw(
      // One ALTER TABLE, two subcommands: a single statement, applied atomically.
      `ALTER TABLE poly_copy_trade_fills DROP CONSTRAINT ${CONSTRAINT}, ADD CONSTRAINT ${CONSTRAINT} ${check} NOT VALID`
    )
  );
}

describe("poly.account.market-maker-pairs.v1 over the order ledger", () => {
  beforeAll(async () => {
    const current = await constraintDefinition();
    if (!current.includes(MAKER)) {
      // Migration 0113 (task.1791071054) not on this base yet: apply its widening.
      originalConstraint = current;
      await replaceConstraint(
        current.replace(
          "'poly.copy-mirror.position-gap'::text",
          `'poly.copy-mirror.position-gap'::text, '${MAKER}'::text`
        )
      );
      expect(await constraintDefinition()).toContain(MAKER);
    }

    const seed = getSeedDb();
    await seed.insert(users).values(
      [OWNER_A, OWNER_B, DELEGATE, STRANGER].map((id) => ({
        id,
        name: `mm-pairs-${id}`,
        walletAddress: hex40(),
      }))
    );
    await seed.insert(billingAccounts).values([
      { id: ACCOUNT_A, ownerUserId: OWNER_A, balanceCredits: 0n },
      { id: ACCOUNT_B, ownerUserId: OWNER_B, balanceCredits: 0n },
    ]);
    await seedAccountGrant(seed, {
      principalId: DELEGATE,
      accountId: ACCOUNT_A,
      approvedBy: OWNER_A,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    });

    const a = { account: ACCOUNT_A, owner: OWNER_A };
    await seed.insert(polyCopyTradeFills).values([
      // C1, the newest condition. Leg tok(1): a filled row and an OPEN row that
      // holds a partial fill (Polymarket LIVE). Leg tok(2): a CANCELED row with
      // shares and an unknown fee, plus a pending row with no shares yet.
      row({ ...a, condition: C1, token: tok(1), status: "filled", price: 0.48, shares: 10, fees: 0, minutesAgo: 10 }),
      row({ ...a, condition: C1, token: tok(1), status: "open", price: 0.47, shares: 5, fees: 0, minutesAgo: 5 }),
      row({ ...a, condition: C1, token: tok(2), status: "canceled", price: 0.5, shares: 10, fees: null, minutesAgo: 8 }),
      row({ ...a, condition: C1, token: tok(2), status: "pending", price: null, shares: null, fees: null, minutesAgo: 1 }),
      // Excluded on C1: a SELL row and another algorithm's row.
      row({ ...a, condition: C1, token: tok(1), status: "filled", price: 0.6, shares: 5, fees: 0, minutesAgo: 4, side: "SELL" }),
      row({ ...a, condition: C1, token: tok(2), status: "filled", price: 0.3, shares: 7, fees: 0, minutesAgo: 3, algorithm: "poly.copy-mirror.position-gap" }),
      // C2: one clean pair at 0.98 with fees recorded as 0, plus a row 10 days old.
      row({ ...a, condition: C2, token: tok(3), status: "filled", price: 0.45, shares: 5, fees: 0, minutesAgo: 60 }),
      row({ ...a, condition: C2, token: tok(4), status: "filled", price: 0.53, shares: 5, fees: 0, minutesAgo: 61 }),
      row({ ...a, condition: C2, token: tok(3), status: "filled", price: 0.4, shares: 5, fees: 0, minutesAgo: 10 * 24 * 60 }),
      // C3: the oldest condition in the window; the probe drops it at limit 2.
      row({ ...a, condition: C3, token: tok(5), status: "filled", price: 0.4, shares: 5, fees: 0, minutesAgo: 120 }),
      // Account B trades C1 too; it must never merge into A.
      row({ account: ACCOUNT_B, owner: OWNER_B, condition: C1, token: tok(1), status: "filled", price: 0.2, shares: 50, fees: 0, minutesAgo: 2 }),
    ]);
  });

  afterAll(async () => {
    const seed = getSeedDb();
    await deleteAccountGrants(seed, [ACCOUNT_A]);
    await seed
      .delete(polyCopyTradeFills)
      .where(inArray(polyCopyTradeFills.billingAccountId, [ACCOUNT_A, ACCOUNT_B]));
    await seed
      .delete(billingAccounts)
      .where(inArray(billingAccounts.id, [ACCOUNT_A, ACCOUNT_B]));
    await seed
      .delete(users)
      .where(inArray(users.id, [OWNER_A, OWNER_B, DELEGATE, STRANGER]));
    if (originalConstraint !== null) await replaceConstraint(originalConstraint);
  });

  it("counts open and canceled rows with shares, drops SELL, other algorithms and unfilled rows, and truncates at the limit", async () => {
    const result = await read(OWNER_A, { billing_account_id: ACCOUNT_A, limit: "2" });
    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    const { data } = result;

    expect(data.truncated).toBe(true);
    expect(data.spine).toBe("poly_copy_trade_fills");
    expect(data.conditions.map((c) => c.condition_id)).toEqual([C1, C2]);

    const c1 = data.conditions[0];
    expect(c1?.market_id).toBe(`prediction-market:polymarket:${C1}`);
    expect(c1?.legs.map((leg) => [leg.token_id, leg.fills, leg.shares])).toEqual([
      [tok(1), 2, 15],
      [tok(2), 1, 10],
    ]);
    expect(c1?.legs[0]?.vwap).toBeCloseTo(7.15 / 15, 9);
    expect(c1?.legs[1]?.vwap).toBeCloseTo(0.5, 9);
    expect(c1?.pairs).toBe(10);
    expect(c1?.pair_cost).toBeCloseTo(7.15 / 15 + 0.5, 9);
    expect(c1?.unmatched_shares).toBe(5);
    expect(c1?.unmatched_cost).toBeCloseTo((5 * 7.15) / 15, 9);
    expect(c1?.total_cost).toBeCloseTo(12.15, 9);
    // The canceled leg's fee is unknown: null at leg and condition, never 0.
    expect(c1?.legs[0]?.fees_usdc).toBe(0);
    expect(c1?.legs[1]?.fees_usdc).toBeNull();
    expect(c1?.fees_usdc).toBeNull();
    expect(c1?.fills_missing_fees).toBe(1);

    // Default window: C2's 10-day-old row is outside the last 7 days.
    const c2 = data.conditions[1];
    expect(c2?.legs.map((leg) => leg.shares)).toEqual([5, 5]);
    expect(c2?.pair_cost).toBeCloseTo(0.98, 9);
    expect(c2?.fees_usdc).toBe(0);
    expect(Date.parse(data.since)).toBeGreaterThan(NOW - 7 * DAY - 5 * MIN);
    expect(Date.parse(data.since)).toBeLessThanOrEqual(Date.now() - 7 * DAY + MIN);

    expect(data.summary).toMatchObject({
      conditions: 2,
      conditions_with_both_legs: 2,
      fills: 5,
      pairs: 15,
      fees_usdc: null,
      fills_missing_fees: 1,
    });
    // Sorted pair costs [0.97667, 0.98]; the upper median is 0.98.
    expect(data.summary.median_pair_cost).toBeCloseTo(0.98, 9);
  });

  it("serves an approved delegate the same facts and denies a stranger and the wrong tenant", async () => {
    const input = { billing_account_id: ACCOUNT_A, limit: "2" };
    const owner = await read(OWNER_A, input);
    const delegate = await read(DELEGATE, input);
    if (owner.status !== "ok" || delegate.status !== "ok") {
      throw new Error(`expected ok, got ${owner.status} / ${delegate.status}`);
    }
    expect(delegate.data.conditions).toEqual(owner.data.conditions);
    expect(delegate.data.summary).toEqual(owner.data.summary);

    const stranger = await read(STRANGER, input);
    expect(stranger.status).not.toBe("ok");
    const wrongTenant = await read(DELEGATE, { billing_account_id: ACCOUNT_B });
    expect(wrongTenant.status).not.toBe("ok");
    expect(wrongTenant.status).toBe(stranger.status);
  });

  it("reads account B alone: its row never merges into A, and A's rows never into B", async () => {
    const b = await read(OWNER_B, { billing_account_id: ACCOUNT_B });
    if (b.status !== "ok") throw new Error(`expected ok, got ${b.status}`);
    expect(b.data.conditions).toHaveLength(1);
    expect(b.data.conditions[0]?.legs).toEqual([
      expect.objectContaining({ token_id: tok(1), fills: 1, shares: 50 }),
    ]);
    expect(b.data.truncated).toBe(false);
  });

  it("narrows to one condition and widens the window on request", async () => {
    const result = await read(OWNER_A, {
      billing_account_id: ACCOUNT_A,
      condition_id: C2.toUpperCase().replace("0X", "0x"),
      since: new Date(NOW - 30 * DAY).toISOString(),
    });
    if (result.status !== "ok") throw new Error(`expected ok, got ${result.status}`);
    expect(result.data.condition_id).toBe(C2);
    expect(result.data.conditions.map((c) => c.condition_id)).toEqual([C2]);
    // The 10-day-old row now counts: tok(3) holds 10 shares at a 0.425 VWAP.
    expect(result.data.conditions[0]?.legs[0]).toMatchObject({
      token_id: tok(3),
      fills: 2,
      shares: 10,
    });
    expect(result.data.conditions[0]?.legs[0]?.vwap).toBeCloseTo(0.425, 9);
    expect(result.data.truncated).toBe(false);
  });
});
