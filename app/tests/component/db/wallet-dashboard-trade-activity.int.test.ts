// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Exact interval boundaries, adaptive buckets and wallet isolation for the
 * wallet trade-activity count (bug.5072).
 *
 * The count is one per saved venue trade (`poly_trader_fills`, the Data API v2
 * `taker_only=false` feed), not one per order-ledger row. These cases pin the
 * documented rules: a partial-fill order that settled as several trades counts
 * every trade, SELLs count, another wallet's trades never count, and an
 * unobserved wallet is unavailable rather than zero.
 */
import { randomUUID } from "node:crypto";
import {
  polyTraderFills,
  polyTraderWallets,
} from "@cogni/poly-db-schema/trader-activity";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readTradeActivity } from "@/features/wallet-analysis/server/tenant-wallet-dashboard-service";

const CAPTURED = new Date("2026-10-08T12:30:00.000Z");
const CONDITION = `0x${"c".repeat(64)}`;

function address(): string {
  return `0x${`${randomUUID()}${randomUUID()}`.replace(/-/g, "").slice(0, 40)}`;
}

const LIVE = { address: address(), connectionKind: "privy_live" as const };
const OTHER = { address: address(), connectionKind: "privy_live" as const };
const PAPER = { address: address(), connectionKind: "paper" as const };
const UNOBSERVED = { address: address(), connectionKind: "privy_live" as const };

type SeedTrade = {
  id: string;
  observedAt: string;
  side?: "BUY" | "SELL";
};

const liveTrades: SeedTrade[] = [
  { id: "before-1y", observedAt: "2025-10-08T12:29:59.999Z" },
  { id: "at-1y", observedAt: "2025-10-08T12:30:00.000Z" },
  { id: "before-ytd", observedAt: "2025-12-31T23:59:59.999Z" },
  { id: "at-ytd", observedAt: "2026-01-01T00:00:00.000Z" },
  { id: "at-1m", observedAt: "2026-09-08T12:30:00.000Z" },
  { id: "at-1w", observedAt: "2026-10-01T12:30:00.000Z" },
  { id: "before-1d", observedAt: "2026-10-07T12:29:59.999Z" },
  { id: "at-1d", observedAt: "2026-10-07T12:30:00.000Z" },
  // One order that settled as two venue trades: both are real trades.
  { id: "split-order-a", observedAt: "2026-10-08T09:00:00.000Z" },
  { id: "split-order-b", observedAt: "2026-10-08T09:00:02.000Z" },
  // A close is a venue trade too.
  { id: "sell", observedAt: "2026-10-08T10:30:00.000Z", side: "SELL" },
  { id: "mid-hour", observedAt: "2026-10-08T11:45:00.000Z" },
  { id: "at-captured", observedAt: "2026-10-08T12:30:00.000Z" },
  { id: "after-captured", observedAt: "2026-10-08T12:30:00.001Z" },
];

describe("wallet dashboard trade activity", () => {
  const db = getSeedDb();
  const walletIds: string[] = [];

  async function seedWallet(
    wallet: { address: string },
    kind: "cogni_wallet" | "paper_wallet",
    trades: readonly SeedTrade[],
    source: "data-api" | "paper-ledger" = "data-api"
  ) {
    const [row] = await db
      .insert(polyTraderWallets)
      .values({
        walletAddress: wallet.address,
        kind,
        label: `trade-activity ${kind}`,
      })
      .returning({ id: polyTraderWallets.id });
    if (!row) throw new Error("wallet seed failed");
    walletIds.push(row.id);
    await db.insert(polyTraderFills).values(
      trades.map((trade) => ({
        traderWalletId: row.id,
        source,
        nativeId: `${source}:${trade.id}`,
        conditionId: CONDITION,
        tokenId: "1",
        side: trade.side ?? "BUY",
        price: "0.5",
        shares: "2",
        sizeUsdc: "1",
        observedAt: new Date(trade.observedAt),
      }))
    );
  }

  beforeAll(async () => {
    await seedWallet(LIVE, "cogni_wallet", liveTrades);
    await seedWallet(OTHER, "cogni_wallet", [
      { id: "other-wallet", observedAt: "2026-10-08T11:00:00.000Z" },
    ]);
    await seedWallet(
      PAPER,
      "paper_wallet",
      [{ id: "paper-trade", observedAt: "2026-10-08T11:00:00.000Z" }],
      "paper-ledger"
    );
  });

  afterAll(async () => {
    // poly_trader_fills cascades from poly_trader_wallets.
    await db
      .delete(polyTraderWallets)
      .where(inArray(polyTraderWallets.id, walletIds));
  });

  it.each([
    ["1D", "hour", 24, 6],
    ["1W", "day", 7, 8],
    ["1M", "day", 30, 9],
    ["1Y", "month", 13, 12],
    ["YTD", "month", 10, 10],
    ["ALL", "year", 2, 13],
  ] as const)(
    "returns %s as %s buckets with exact cutoff facts",
    async (interval, expectedUnit, expectedBuckets, expectedTotal) => {
      const actual = await readTradeActivity(db, LIVE, CAPTURED, interval);

      expect(actual.bucketUnit).toBe(expectedUnit);
      expect(actual.buckets).toHaveLength(expectedBuckets);
      expect(actual.buckets.reduce((sum, bucket) => sum + bucket.n, 0)).toBe(
        expectedTotal
      );
    }
  );

  it("includes both exact rolling boundaries and the captured-at instant", async () => {
    const day = await readTradeActivity(db, LIVE, CAPTURED, "1D");
    expect(day.buckets[0]).toEqual({
      start: "2026-10-07T12:30:00.000Z",
      n: 1,
    });
    expect(day.buckets.at(-1)).toEqual({
      start: "2026-10-08T11:30:00.000Z",
      n: 2,
    });
  });

  it("counts every venue trade of a split order and counts SELLs", async () => {
    const day = await readTradeActivity(db, LIVE, CAPTURED, "1D");
    // 09:00:00 and 09:00:02 share the 08:30 bucket; the 10:30 SELL opens the next-but-one.
    const countAt = (start: string) =>
      day.buckets.find((bucket) => bucket.start === start)?.n;
    expect(countAt("2026-10-08T08:30:00.000Z")).toBe(2);
    expect(countAt("2026-10-08T09:30:00.000Z")).toBe(0);
    expect(countAt("2026-10-08T10:30:00.000Z")).toBe(1);
  });

  it("isolates wallets and trade provenance", async () => {
    const other = await readTradeActivity(db, OTHER, CAPTURED, "1D");
    expect(other.buckets.reduce((sum, bucket) => sum + bucket.n, 0)).toBe(1);
    const paper = await readTradeActivity(db, PAPER, CAPTURED, "1D");
    expect(paper.buckets.reduce((sum, bucket) => sum + bucket.n, 0)).toBe(1);
    // A live wallet address read as paper has no paper_wallet identity row.
    await expect(
      readTradeActivity(
        db,
        { address: LIVE.address, connectionKind: "paper" },
        CAPTURED,
        "1D"
      )
    ).rejects.toThrow("trade_activity_wallet_not_observed");
  });

  it("reports an unobserved wallet as unavailable, never zero", async () => {
    await expect(
      readTradeActivity(db, UNOBSERVED, CAPTURED, "1W")
    ).rejects.toThrow("trade_activity_wallet_not_observed");
  });
});
