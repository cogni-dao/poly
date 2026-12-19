// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** Real PostgreSQL: false-error history, atomic native replacement, cursor isolation. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  polyMarketOutcomes,
  polyTraderCurrentPositions,
  polyTraderFills,
  polyTraderIngestionCursors,
  polyTraderPositionSnapshots,
  polyTraderWallets,
} from "@cogni/poly-db-schema/trader-activity";
import type { LoggerPort } from "@cogni/poly-market-provider";
import type { PolymarketDataApiClient } from "@cogni/poly-market-provider/adapters/polymarket";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { getCopyTradeInvestigationSummary } from "@/features/wallet-analysis/server/copy-trade-investigation-service";
import { readEconomicPositionProjection } from "@/features/wallet-analysis/server/economic-position-read-model";
import { recoverEconomicObservations } from "@/features/wallet-analysis/server/economic-observation-recovery";
import {
  billingAccounts,
  polyCopyTradeFills,
  polyWalletConnections,
  users,
} from "@/shared/db/schema";

const fixture = JSON.parse(
  readFileSync(
    new URL("../../_fixtures/poly/economic-recovery-bcgame.json", import.meta.url),
    "utf8",
  ),
);

describe("native economic observation persistence", () => {
  it("recovers both false-error legs once, preserving execution/fill cursors and exact native economics", async () => {
    const db = getSeedDb();
    const suffix = randomUUID();
    const userId = `native-user-${suffix}`;
    const account = `native-account-${suffix}`;
    const address = `0x${suffix.replaceAll("-", "").padStart(40, "0")}`;
    const conditionId = fixture.provenance.conditionId;
    const positions = fixture.positions.map((row: Record<string, unknown>) => ({
      ...row,
      proxy_wallet: address,
    }));
    const activity = fixture.activity.map((row: Record<string, unknown>) => ({
      ...row,
      proxy_wallet: address,
    }));
    const winner = positions.find((row: { current_price: number }) => row.current_price === 1);
    const loser = positions.find((row: { current_price: number }) => row.current_price === 0);
    await db.insert(users).values({ id: userId, name: "native economic test" });
    await db
      .insert(billingAccounts)
      .values({ id: account, ownerUserId: userId, balanceCredits: 0n });
    await db
      .insert(polyWalletConnections)
      .values({
        billingAccountId: account,
        createdByUserId: userId,
        address,
        funderAddress: address,
        privyWalletId: suffix,
        clobApiKeyCiphertext: Buffer.from("test"),
        encryptionKeyId: "test",
        custodialConsentAcceptedAt: new Date(),
        custodialConsentActorKind: "user",
        custodialConsentActorId: userId,
      });
    const [wallet] = await db
      .insert(polyTraderWallets)
      .values({ walletAddress: address, kind: "cogni_wallet", label: suffix })
      .returning();
    if (!wallet || !winner || !loser) throw new Error("fixture failed");
    const now = new Date("2026-10-15T14:35:00Z");
    // bug.5195: recovery attempts only conditions whose held tokens are terminal.
    // CLOB writer shape (UNIQUE_WINNER_FINAL): payout null on both rows; the
    // winner consensus must still reach the receipt read.
    await db.insert(polyMarketOutcomes).values([
      { conditionId, tokenId: winner.token_id, outcome: "winner", payout: null, resolvedAt: new Date("2026-10-15T13:00:00Z") },
      { conditionId, tokenId: loser.token_id, outcome: "loser", payout: null, resolvedAt: new Date("2026-10-15T13:00:00Z") },
    ]);
    await db
      .insert(polyCopyTradeFills)
      .values({
        billingAccountId: account,
        createdByUserId: userId,
        targetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        fillId: suffix,
        clientOrderId: suffix,
        marketId: `prediction-market:polymarket:${conditionId}`,
        observedAt: new Date("2026-10-15T12:00:00Z"),
        status: "error",
        mode: "live",
        attributes: { condition_id: conditionId, token_id: winner.token_id, size_usdc: "50" },
      });
    await db
      .insert(polyTraderIngestionCursors)
      .values({
        traderWalletId: wallet.id,
        source: "data-api-trades",
        lastSeenAt: now,
        lastSuccessAt: now,
        status: "ok",
      });
    const oldInventoryAt = new Date("2026-10-15T14:30:00Z");
    await db.insert(polyTraderCurrentPositions).values({ traderWalletId: wallet.id, conditionId, tokenId: winner.token_id,
      shares: "229.28", costBasisUsdc: "49.23874", currentValueUsdc: "229.28", avgPrice: "0.21475375",
      active: false, contentHash: "pre-redemption-positive", firstObservedAt: new Date("2026-10-15T12:00:00Z"), lastObservedAt: oldInventoryAt,
      raw: { redeemable: true, curPrice: 1 } });
    await db.insert(polyTraderIngestionCursors).values({ traderWalletId: wallet.id, source: "data-api-positions", lastSuccessAt: now, status: "ok" });
    const listClosed = vi.fn().mockResolvedValue({ positions, requestCount: 1 });
    const listActivity = vi.fn().mockResolvedValue({ activity, requestCount: 1 });
    const readSettlement = vi
      .fn()
      .mockResolvedValue({
        txHash: fixture.receipt.transactionHash,
        blockNumber: BigInt(fixture.receipt.blockNumber).toString(),
        blockHash: fixture.receipt.blockHash,
        logIndex: Number(
          fixture.receipt.logs.find(
            (row: { address: string; topics: string[] }) =>
              row.address.toLowerCase() === "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb" &&
              row.topics.length === 3,
          ).logIndex,
        ),
        collateral: "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb",
        atomicAmount: "229280000",
        recipient: address,
        conditionId,
        tokenId: winner.token_id,
        sharesAtomic: "229280000",
      });
    // Real CTF balanceOfBatch for both bcgame tokens: both redeemed to 0.
    const readBalances = vi.fn().mockResolvedValue(new Map([[winner.token_id, 0n], [loser.token_id, 0n]]));
    const client = {
      listUserPositionsV2Raw: listClosed,
      listConditionActivityV2: listActivity,
    } as unknown as PolymarketDataApiClient;
    const input = {
      db,
      client,
      readSettlement: { readSettlement, readBalances },
      logger: { info: vi.fn() } as unknown as LoggerPort,
      now,
    };
    try {
      await recoverEconomicObservations(input);
      const before = await db
        .select()
        .from(polyTraderPositionSnapshots)
        .where(eq(polyTraderPositionSnapshots.traderWalletId, wallet.id));
      const read = await readEconomicPositionProjection({
        db,
        billingAccountId: account,
        walletAddress: address,
        connectionKind: "privy_live",
        capturedAt: new Date(now.getTime() + 1000),
        interval: "1W",
      });
      expect(read.positionsMtm).toBeNull(); // payout cannot coexist with an older positive MTM
      expect(read.positionFacts.find((row) => row.tokenId === winner.token_id)?.inventoryCoverage).toBe("unavailable");
      const current = await db.select().from(polyTraderCurrentPositions).where(eq(polyTraderCurrentPositions.traderWalletId, wallet.id));
      expect(current[0]?.shares).toBe("229.28000000");
      expect(current[0]?.lastObservedAt).toEqual(oldInventoryAt); // history does not publish inventory
      expect(read.closedCount).toBe(2);
      expect(read.closedPositions).toHaveLength(2);
      const proof = read.closedPositions.find(
        (row) => row.asset === winner.token_id,
      )?.economicProof;
      expect(proof).toMatchObject({
        coverage: "complete",
        buyUsdc: 49.23874,
        buyShares: 229.28,
        redeemUsdc: 229.28,
        lifetimePnlUsdc: 180.04126,
        sourceRecordCount: 30,
      });
      expect(read.closedPositions.find((row) => row.asset === winner.token_id)).toMatchObject({
        entryPrice: 0.21475375,
        size: 229.28,
        status: "closed",
        pnlUsd: 180.04,
      });
      // Future observations must not consume this tick's recovery slot.
      await db.insert(polyTraderCurrentPositions).values({
        traderWalletId: wallet.id, conditionId: `0x${"fa".repeat(32)}`, tokenId: "999999",
        shares: "1", costBasisUsdc: "1", currentValueUsdc: "1", avgPrice: "1", active: true,
        contentHash: "future-observation", firstObservedAt: new Date(now.getTime() + 86400000),
        lastObservedAt: new Date(now.getTime() + 86400000), raw: {},
      });
      await recoverEconomicObservations({ ...input, now: new Date(now.getTime() + 60_000) });
      expect(
        await db
          .select()
          .from(polyTraderPositionSnapshots)
          .where(eq(polyTraderPositionSnapshots.traderWalletId, wallet.id)),
      ).toEqual(before);
      expect(listClosed).toHaveBeenCalledTimes(1);
      expect(listActivity).toHaveBeenCalledTimes(1);
      expect(readSettlement).toHaveBeenCalledTimes(1);
      expect(
        await db
          .select()
          .from(polyTraderFills)
          .where(eq(polyTraderFills.traderWalletId, wallet.id)),
      ).toEqual([]);
      const cursor = await db
        .select()
        .from(polyTraderIngestionCursors)
        .where(eq(polyTraderIngestionCursors.traderWalletId, wallet.id));
      expect(cursor).toHaveLength(2);
      expect(cursor.find((row) => row.source === "data-api-trades")?.lastSeenAt).toEqual(now);
      const ledger = await db
        .select()
        .from(polyCopyTradeFills)
        .where(eq(polyCopyTradeFills.billingAccountId, account));
      expect(ledger[0]?.status).toBe("error");
      expect(ledger[0]?.orderId).toBeNull();
      // Only a newer canonical publication can clear the held inventory.
      await db.update(polyTraderCurrentPositions).set({ shares: "0", currentValueUsdc: "0", lastObservedAt: now }).where(eq(polyTraderCurrentPositions.traderWalletId, wallet.id));
      const afterPublication = await readEconomicPositionProjection({ db, billingAccountId: account, walletAddress: address, connectionKind: "privy_live", capturedAt: new Date(now.getTime()+1000), interval: "1W" });
      expect(afterPublication.positionsMtm).toBe(0);
      expect(afterPublication.closedPositions.find((row) => row.asset === winner.token_id)?.economicProof?.lifetimePnlUsdc).toBe(180.04126);
      // Populate 31 more recent exits so the audited winner is outside newest 30.
      await db.insert(polyTraderFills).values(Array.from({length:31}, (_, i) =>
        (["BUY", "SELL"] as const).map((side) => ({
          traderWalletId: wallet.id, source: "data-api" as const,
          nativeId: `preview-${side}-${i}`, conditionId: `${conditionId}-preview-${i}`,
          tokenId: `preview-${i}`, side, price: "0.5", shares: "1", sizeUsdc: "0.5",
          observedAt: new Date(now.getTime() - (side === "BUY" ? 1000 : 0)), raw: {},
        }))
      ).flat());
      const bounded = await readEconomicPositionProjection({ db, billingAccountId: account, walletAddress: address,
        connectionKind: "privy_live", capturedAt: new Date(now.getTime()+1000), interval: "1W" });
      expect(bounded.closedPositions).toHaveLength(30);
      expect(bounded.closedPositions.some((row) => row.asset === winner.token_id)).toBe(false);
      // Exact-condition proof is independent of global preview ordering/caps.
      const requested = {
        billing_account_id: account,
        condition_id: conditionId,
        mode: "live" as const,
        token_id: winner.token_id,
      };
      const detail = await getCopyTradeInvestigationSummary(db, requested);
      expect(detail?.economic_proofs).toEqual([
        { mode: "live", token_id: winner.token_id, proof },
      ]);
      expect(detail?.economic_proofs_truncated).toBe(false);
      expect(
        (
          await getCopyTradeInvestigationSummary(db, {
            ...requested,
            token_id: "not-this-token",
          })
        )?.economic_proofs,
      ).toEqual([]);
      expect(
        await getCopyTradeInvestigationSummary(db, {
          ...requested,
          mode: "paper",
        }),
      ).toBeNull();
      expect(
        await getCopyTradeInvestigationSummary(db, {
          ...requested,
          billing_account_id: `other-${suffix}`,
        }),
      ).toBeNull();
    } finally {
      await db.delete(polyMarketOutcomes).where(eq(polyMarketOutcomes.conditionId, conditionId));
      await db.delete(polyCopyTradeFills).where(eq(polyCopyTradeFills.billingAccountId, account));
      await db.delete(polyTraderWallets).where(eq(polyTraderWallets.id, wallet.id));
      await db
        .delete(polyWalletConnections)
        .where(eq(polyWalletConnections.billingAccountId, account));
      await db.delete(billingAccounts).where(eq(billingAccounts.id, account));
      await db.delete(users).where(eq(users.id, userId));
    }
  });

  it("recovers held resolved losers at chain balance (bug.5195) and full SELL exits without settlements (bug.5147)", async () => {
    const db = getSeedDb();
    const suffix = randomUUID();
    const userId = `loser-exit-user-${suffix}`;
    const account = `loser-exit-account-${suffix}`;
    const address = `0x${suffix.replaceAll("-", "").padStart(40, "0")}`;
    const loserCond = `0x${`a${suffix.replaceAll("-", "")}`.slice(0, 64).padEnd(64, "0")}`;
    const exitCond = `0x${`b${suffix.replaceAll("-", "")}`.slice(0, 64).padEnd(64, "0")}`;
    // Unresolved market: largest materiality, so only the terminal gate skips it.
    const openCond = `0x${`c${suffix.replaceAll("-", "")}`.slice(0, 64).padEnd(64, "0")}`;
    const loserTok = "71001";
    const exitTok = "72001";
    const openTok = "73001";
    // Retries (attempted after resolution): the older attempt goes first even
    // though the newer one is more material.
    const retryOld = `0x${`d${suffix.replaceAll("-", "")}`.slice(0, 64).padEnd(64, "0")}`;
    const retryNew = `0x${`e${suffix.replaceAll("-", "")}`.slice(0, 64).padEnd(64, "0")}`;
    // A stated winner payout other than 1 is no consensus: no receipt read.
    const halfCond = `0x${`f${suffix.replaceAll("-", "")}`.slice(0, 64).padEnd(64, "0")}`;
    const halfTok = "75001";
    const now = new Date("2026-10-16T12:00:00Z");

    await db.insert(users).values({ id: userId, name: "loser/exit recovery test" });
    await db.insert(billingAccounts).values({ id: account, ownerUserId: userId, balanceCredits: 0n });
    await db.insert(polyWalletConnections).values({
      billingAccountId: account,
      createdByUserId: userId,
      address,
      funderAddress: address,
      privyWalletId: suffix,
      clobApiKeyCiphertext: Buffer.from("test"),
      encryptionKeyId: "test",
      custodialConsentAcceptedAt: new Date(),
      custodialConsentActorKind: "user",
      custodialConsentActorId: userId,
    });
    const [wallet] = await db
      .insert(polyTraderWallets)
      .values({ walletAddress: address, kind: "cogni_wallet", label: suffix })
      .returning();
    if (!wallet) throw new Error("wallet seed failed");

    try {
      await db.insert(polyTraderIngestionCursors).values([
        { traderWalletId: wallet.id, source: "data-api-trades", lastSeenAt: now, lastSuccessAt: now, status: "ok" },
        { traderWalletId: wallet.id, source: "data-api-positions", lastSuccessAt: now, status: "ok" },
      ]);
      await db.insert(polyMarketOutcomes).values([
        {
          conditionId: loserCond,
          tokenId: loserTok,
          outcome: "loser",
          payout: null,
          resolvedAt: new Date("2026-10-15T20:00:00Z"),
          updatedAt: new Date("2026-10-15T20:05:00Z"),
        },
        {
          conditionId: exitCond,
          tokenId: exitTok,
          outcome: "winner",
          payout: "1",
          // Newly terminal: resolved after the loser, so it is attempted first.
          resolvedAt: new Date("2026-10-15T21:00:00Z"),
          updatedAt: new Date("2026-10-15T21:05:00Z"),
        },
        { conditionId: openCond, tokenId: openTok, outcome: "unknown", payout: null, resolvedAt: null },
        ...[retryOld, retryNew].map((conditionId, i) => ({ conditionId, tokenId: `7400${i}`, outcome: "loser",
          payout: null, resolvedAt: new Date("2026-10-15T08:00:00Z") })),
        { conditionId: halfCond, tokenId: halfTok, outcome: "winner", payout: "0.5", resolvedAt: new Date("2026-10-15T19:00:00Z") },
      ]);
      await db.insert(polyTraderPositionSnapshots).values([retryOld, retryNew].map((conditionId, i) => ({
        traderWalletId: wallet.id, conditionId, tokenId: `7400${i}`, shares: "0", costBasisUsdc: "0",
        currentValueUsdc: "0", avgPrice: "0", contentHash: `prior-attempt-${i}`,
        capturedAt: new Date(i === 0 ? "2026-10-16T09:00:00Z" : "2026-10-16T10:00:00Z"),
        // Same shape as the attempt row recovery writes.
        raw: { economicObservationV1: { version: 1, coverage: "partial", reasons: ["recovery_pending"],
          fetchedAt: i === 0 ? "2026-10-16T09:00:00.000Z" : "2026-10-16T10:00:00.000Z" } },
      })));
      await db.insert(polyCopyTradeFills).values([
        {
          billingAccountId: account,
          createdByUserId: userId,
          targetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          fillId: `loser-${suffix}`,
          clientOrderId: `loser-${suffix}`,
          marketId: `prediction-market:polymarket:${loserCond}`,
          observedAt: new Date("2026-10-15T10:00:00Z"),
          status: "filled",
          mode: "live",
          attributes: { condition_id: loserCond, token_id: loserTok, size_usdc: "25" },
        },
        {
          billingAccountId: account,
          createdByUserId: userId,
          targetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          fillId: `exit-${suffix}`,
          clientOrderId: `exit-${suffix}`,
          marketId: `prediction-market:polymarket:${exitCond}`,
          observedAt: new Date("2026-10-15T11:00:00Z"),
          status: "filled",
          mode: "live",
          attributes: { condition_id: exitCond, token_id: exitTok, size_usdc: "10" },
        },
        {
          billingAccountId: account,
          createdByUserId: userId,
          targetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          fillId: `open-${suffix}`,
          clientOrderId: `open-${suffix}`,
          marketId: `prediction-market:polymarket:${openCond}`,
          observedAt: new Date("2026-10-15T12:00:00Z"),
          status: "filled",
          mode: "live",
          attributes: { condition_id: openCond, token_id: openTok, size_usdc: "100" },
        },
        ...[retryOld, retryNew].map((conditionId, i) => ({
          billingAccountId: account,
          createdByUserId: userId,
          targetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          fillId: `retry-${i}-${suffix}`,
          clientOrderId: `retry-${i}-${suffix}`,
          marketId: `prediction-market:polymarket:${conditionId}`,
          observedAt: new Date("2026-10-15T07:00:00Z"),
          status: "filled",
          mode: "live" as const,
          attributes: { condition_id: conditionId, token_id: `7400${i}`, size_usdc: i === 0 ? "5" : "50" },
        })),
        {
          billingAccountId: account,
          createdByUserId: userId,
          targetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          fillId: `half-${suffix}`,
          clientOrderId: `half-${suffix}`,
          marketId: `prediction-market:polymarket:${halfCond}`,
          observedAt: new Date("2026-10-15T09:00:00Z"),
          status: "filled",
          mode: "live",
          attributes: { condition_id: halfCond, token_id: halfTok, size_usdc: "4" },
        },
      ]);

      const readSettlement = vi.fn();
      // The loser is still held on chain (bug.5195); the sold-out winner is 0.
      const readBalances = vi.fn(async ({ tokenIds }: { tokenIds: readonly string[] }) =>
        new Map(tokenIds.map((id) => [id, id === loserTok ? 25_000_000n : 0n])));
      const client = {
        listUserPositionsV2Raw: vi.fn(async (_w: string, opts: { conditions?: string[] }) => ({
          requestCount: 1,
          positions: [retryOld, retryNew, halfCond].includes(opts.conditions?.[0] ?? "") ? [] : opts.conditions?.[0] === loserCond
            ? [
                {
                  condition_id: loserCond,
                  token_id: loserTok,
                  current_price: 0,
                  total_size: 25,
                  current_size: 0,
                  first_entry_at: Math.floor(Date.parse("2026-10-15T10:00:00Z") / 1000),
                  last_event_at: Math.floor(Date.parse("2026-10-15T20:00:00Z") / 1000),
                },
              ]
            : [
                {
                  condition_id: exitCond,
                  token_id: exitTok,
                  current_price: 1,
                  total_size: 20,
                  current_size: 0,
                  first_entry_at: Math.floor(Date.parse("2026-10-15T11:00:00Z") / 1000),
                  last_event_at: Math.floor(Date.parse("2026-10-15T12:00:00Z") / 1000),
                },
              ],
        })),
        listConditionActivityV2: vi.fn(async (_w: string, opts: { conditionId: string }) => ({
          requestCount: 1,
          activity: [retryOld, retryNew].includes(opts.conditionId) ? [] : opts.conditionId === halfCond
            ? [
                { type: "TRADE", id: `buy-h-${suffix}`, token_id: halfTok, side: "BUY", size: 10, usdc_size: 4 },
                { type: "REDEEM", id: `redeem-h-${suffix}`, token_id: halfTok, size: 10, usdc_size: 10,
                  transaction_hash: `0x${"ab".repeat(32)}` },
              ]
            : opts.conditionId === loserCond
            ? [{ type: "TRADE", id: `buy-l-${suffix}`, token_id: loserTok, side: "BUY", size: 25, usdc_size: 10 }]
            : [
                { type: "TRADE", id: `buy-e-${suffix}`, token_id: exitTok, side: "BUY", size: 20, usdc_size: 8 },
                { type: "TRADE", id: `sell-e-${suffix}`, token_id: exitTok, side: "SELL", size: 20, usdc_size: 11.5 },
              ],
        })),
      } as unknown as PolymarketDataApiClient;

      const recoverInput = {
        db,
        client,
        readSettlement: { readSettlement, readBalances },
        logger: { info: vi.fn() } as unknown as LoggerPort,
        now,
      };
      // Newly terminal first, newest resolution first (exit resolved 21:00)
      // despite lower materiality; then retries, oldest attempt first. The
      // unresolved $100 market is never attempted, so a fifth tick is idle.
      for (let tick = 0; tick < 6; tick += 1) await recoverEconomicObservations(recoverInput);
      // The 0.5-payout winner is attempted but never reaches a receipt read.
      expect(readSettlement).not.toHaveBeenCalled();
      expect(
        vi.mocked(client.listConditionActivityV2).mock.calls.map(([, opts]) => opts.conditionId),
      ).toEqual([exitCond, loserCond, halfCond, retryOld, retryNew]);
      const half = await db.select().from(polyTraderPositionSnapshots)
        .where(eq(polyTraderPositionSnapshots.conditionId, halfCond));
      const halfObservation = half.map((row) => (row.raw as { economicObservationV1?: { coverage: string; reasons: string[]; tokenId?: string } })
        .economicObservationV1).find((row) => row?.tokenId === halfTok);
      expect(halfObservation).toMatchObject({ coverage: "partial" });
      expect(halfObservation?.reasons).toContain("settlement_unverified");
      const openAttempts = await db
        .select()
        .from(polyTraderPositionSnapshots)
        .where(eq(polyTraderPositionSnapshots.conditionId, openCond));
      expect(openAttempts).toEqual([]);

      const projection = await readEconomicPositionProjection({
        db,
        billingAccountId: account,
        walletAddress: address,
        connectionKind: "privy_live",
        capturedAt: new Date(now.getTime() + 1000),
        interval: "1W",
      });
      expect(projection.closedPositions.find((p) => p.asset === loserTok)).toMatchObject({
        status: "closed",
        pnlUsd: -10,
        economicProof: expect.objectContaining({ coverage: "complete", lifetimePnlUsdc: -10 }),
      });
      const soldExit = projection.closedPositions.find((p) => p.asset === exitTok);
      expect(soldExit).toMatchObject({
        status: "closed",
        pnlUsd: 3.5,
        economicProof: expect.objectContaining({ coverage: "complete", lifetimePnlUsdc: 3.5 }),
      });
      expect(soldExit?.lifecycleState).not.toBe("winner");
    } finally {
      await db.delete(polyMarketOutcomes).where(eq(polyMarketOutcomes.conditionId, loserCond));
      await db.delete(polyMarketOutcomes).where(eq(polyMarketOutcomes.conditionId, exitCond));
      await db.delete(polyMarketOutcomes).where(eq(polyMarketOutcomes.conditionId, openCond));
      for (const conditionId of [retryOld, retryNew, halfCond])
        await db.delete(polyMarketOutcomes).where(eq(polyMarketOutcomes.conditionId, conditionId));
      await db.delete(polyCopyTradeFills).where(eq(polyCopyTradeFills.billingAccountId, account));
      await db.delete(polyTraderWallets).where(eq(polyTraderWallets.id, wallet.id));
      await db.delete(polyWalletConnections).where(eq(polyWalletConnections.billingAccountId, account));
      await db.delete(billingAccounts).where(eq(billingAccounts.id, account));
      await db.delete(users).where(eq(users.id, userId));
    }
  });
});
