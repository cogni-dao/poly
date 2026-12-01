// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/comparison-snapshot-read`
 * Purpose: Prove the persisted trader-comparison read model (bug.5070) against real
 *   Postgres, which also proves migration 0096 applies: write -> read round trip of the
 *   contract-shaped payload, upsert overwrites per (wallet, interval), the stale-target
 *   listing returns missing/old pairs for fixed + Cogni wallets only, and a degraded result is
 *   never written.
 * Scope: Seeds synthetic wallets into the testcontainers Postgres; no fills needed (the live
 *   compute is covered by the rollup parity suite).
 * Invariants under test: EXACT_NOT_APPROXIMATE, NEVER_PERSIST_DEGRADED, SINGLE_WRITER upsert
 *   (comparison-snapshot-service docstring).
 * Side-effects: IO (test database seed + cleanup)
 * Links: src/features/wallet-analysis/server/comparison-snapshot-service.ts, work/items/bug.5070
 * @public
 */

import type { PolyResearchTraderComparisonTrader } from "@cogni/poly-node-contracts";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  listStaleComparisonSnapshotTargets,
  readComparisonSnapshots,
  writeComparisonSnapshot,
} from "@/features/wallet-analysis/server/comparison-snapshot-service";
import {
  buildTradeSizePnlFromBucketRows,
  TRADER_COMPARISON_BUDGET_WARNING_CODE,
  type TraderComparisonWalletResult,
} from "@/features/wallet-analysis/server/trader-comparison-service";
import {
  polyResearchComparisonSnapshots,
  polyTraderWallets,
} from "@/shared/db/schema";

type ServiceDb = Parameters<typeof readComparisonSnapshots>[0];

const SUFFIX = Date.now().toString(16).padStart(8, "0").slice(-8);
const addr = (n: number): `0x${string}` =>
  `0x${`b5070${SUFFIX}`.padEnd(39, "0")}${n}`;

const seededWalletIds: string[] = [];

async function seedWallet(
  address: string,
  kind: "copy_target" | "cogni_wallet",
  opts: { disabled?: boolean } = {}
): Promise<string> {
  const inserted = await getSeedDb()
    .insert(polyTraderWallets)
    .values({
      walletAddress: address,
      kind,
      label: `snap-${address.slice(-3)}`,
      ...(opts.disabled ? { disabledAt: new Date() } : {}),
    })
    .returning({ id: polyTraderWallets.id });
  const id = inserted[0]?.id;
  if (!id) throw new Error("failed to seed wallet");
  seededWalletIds.push(id);
  return id;
}

function trader(
  address: string,
  tradeCount: number
): PolyResearchTraderComparisonTrader {
  return {
    address: address as `0x${string}`,
    label: "stored",
    isObserved: true,
    traderKind: "copy_target",
    interval: "1W",
    observedSince: null,
    lastObservedAt: null,
    observationStatus: null,
    pnl: { usdc: 1.5, history: [{ ts: "2026-11-30T00:00:00.000Z", pnl: 1.5 }] },
    trades: {
      count: tradeCount,
      buyCount: tradeCount,
      sellCount: 0,
      notionalUsdc: 10,
      buyUsdc: 10,
      sellUsdc: 0,
      marketCount: 1,
    },
    tradeSizePnl: buildTradeSizePnlFromBucketRows([]),
  };
}

function result(
  address: string,
  tradeCount: number,
  capturedAt: Date
): TraderComparisonWalletResult {
  return {
    address: address as `0x${string}`,
    capturedAt: capturedAt.toISOString(),
    trader: trader(address, tradeCount),
    warnings: [],
  };
}

describe("comparison snapshot read model (bug.5070) — real Postgres", () => {
  afterAll(async () => {
    if (seededWalletIds.length === 0) return;
    const db = getSeedDb();
    await db
      .delete(polyResearchComparisonSnapshots)
      .where(inArray(polyResearchComparisonSnapshots.traderWalletId, seededWalletIds));
    await db
      .delete(polyTraderWallets)
      .where(inArray(polyTraderWallets.id, seededWalletIds));
  });

  it("round-trips the exact trader payload, overwrites per (wallet, interval), keeps intervals separate", async () => {
    const db = getSeedDb() as unknown as ServiceDb;
    const a = addr(1);
    const b = addr(2);
    await seedWallet(a, "copy_target");
    await seedWallet(b, "copy_target");

    const t0 = new Date(Date.now() - 120_000);
    expect(await writeComparisonSnapshot(db, result(a, 3, t0), "1W", 250)).toBe(true);
    expect(await writeComparisonSnapshot(db, result(b, 7, t0), "1W", 90)).toBe(true);
    expect(await writeComparisonSnapshot(db, result(a, 9, t0), "ALL", 4000)).toBe(true);

    const first = await readComparisonSnapshots(db, [a, b], "1W");
    expect(first.get(a)?.trader).toEqual(trader(a, 3));
    expect(first.get(b)?.trader).toEqual(trader(b, 7));
    expect(first.get(a)?.capturedAt).toBe(t0.toISOString());

    // Upsert replaces the (a, 1W) row only.
    const t1 = new Date(Date.now() - 30_000);
    expect(await writeComparisonSnapshot(db, result(a, 4, t1), "1W", 260)).toBe(true);
    const second = await readComparisonSnapshots(db, [a, b], "1W");
    expect(second.get(a)?.trader.trades.count).toBe(4);
    expect(second.get(a)?.capturedAt).toBe(t1.toISOString());
    expect(second.get(b)?.trader.trades.count).toBe(7);
    const all = await readComparisonSnapshots(db, [a], "ALL");
    expect(all.get(a)?.trader.trades.count).toBe(9);

    // A wallet without a snapshot is simply absent (caller computes live).
    expect((await readComparisonSnapshots(db, [addr(3)], "1W")).size).toBe(0);
  });

  it("never writes a degraded result, and refuses a wallet that is not observed", async () => {
    const db = getSeedDb() as unknown as ServiceDb;
    const c = addr(4);
    await seedWallet(c, "copy_target");
    const degraded: TraderComparisonWalletResult = {
      address: c,
      capturedAt: new Date().toISOString(),
      trader: null,
      warnings: [
        { wallet: c, code: TRADER_COMPARISON_BUDGET_WARNING_CODE, message: "x" },
      ],
    };
    expect(await writeComparisonSnapshot(db, degraded, "1M", 1)).toBe(false);
    expect((await readComparisonSnapshots(db, [c], "1M")).size).toBe(0);

    expect(
      await writeComparisonSnapshot(db, result(addr(9), 1, new Date()), "1M", 1)
    ).toBe(false);
  });

  it("lists missing and old snapshots for fixed + Cogni wallets only, skipping disabled and other wallets", async () => {
    const db = getSeedDb() as unknown as ServiceDb;
    const fixed = addr(5);
    const cogni = addr(6);
    const other = addr(7);
    const disabledCogni = addr(8);
    await seedWallet(fixed, "copy_target");
    await seedWallet(cogni, "cogni_wallet");
    await seedWallet(other, "copy_target");
    await seedWallet(disabledCogni, "cogni_wallet", { disabled: true });

    // Fresh snapshot for fixed@1D, old snapshot for fixed@1W.
    await writeComparisonSnapshot(db, result(fixed, 1, new Date()), "1D", 1);
    await writeComparisonSnapshot(
      db,
      result(fixed, 1, new Date(Date.now() - 3_600_000)),
      "1W",
      1
    );

    const targets = (
      await listStaleComparisonSnapshotTargets(db, {
        fixedAddresses: [fixed],
        refreshAfterMs: 600_000,
      })
    ).filter((t) => [fixed, cogni, other, disabledCogni].includes(t.address as `0x${string}`));
    const key = (t: { address: string; interval: string }) =>
      `${t.address.slice(-1)}:${t.interval}`;
    const keys = targets.map(key);

    expect(keys).toEqual(
      expect.arrayContaining([
        "5:1W", // old
        "5:1M", // missing
        "5:ALL", // missing
        "6:1D", // cogni wallet, missing
        "6:1W",
        "6:1M",
        "6:ALL",
      ])
    );
    expect(keys).not.toContain("5:1D"); // fresh
    expect(keys.some((k) => k.startsWith("7:"))).toBe(false); // not fixed, not cogni
    expect(keys.some((k) => k.startsWith("8:"))).toBe(false); // disabled
    // Missing snapshots sort before the old one.
    expect(keys.indexOf("5:1M")).toBeLessThan(keys.indexOf("5:1W"));
  });
});
