// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/component/db/write-on-change`
 * Purpose: Real-Postgres proofs that Poly tick writers rewrite only rows that changed.
 * Scope: Current-position observer upsert, P/L point upsert, price-history upsert.
 * Invariants:
 *   - UNCHANGED_ROW_KEEPS_ITS_VERSION: an unchanged P/L or price row keeps its `xmin`
 *     across a second identical tick (a rewrite would change it).
 *   - STAMP_EVERY_TICK: an unchanged current position still gets a newer
 *     `last_observed_at` (generation proof for the economic read model).
 *   - PNL_STAYS_FRESH: a flat series is stamped on its newest row only, and the
 *     reader keeps answering `available`.
 * Side-effects: testcontainers Postgres only.
 * Links: work item task.1791071029, atom poly-write-on-change
 * @public
 */

import { randomBytes } from "node:crypto";
import postgres from "postgres";
import {
  polyMarketPriceHistory,
  polyTraderCurrentPositions,
  polyTraderUserPnlPoints,
  polyTraderWallets,
} from "@cogni/poly-db-schema/trader-activity";
import type {
  PolymarketDataApiClient,
  PolymarketUserPosition,
} from "@cogni/poly-market-provider/adapters/polymarket";
import { getSeedDb } from "@tests/_fixtures/db/seed-client";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  runPriceHistoryTick,
  type PriceHistoryTickDeps,
} from "@/features/wallet-analysis/server/price-history-service";
import {
  PNL_FRESHNESS_MS,
  PNL_HEARTBEAT_MS,
  fetchAndPersistTradingWalletPnlHistory,
  getTradingWalletPnlHistoryRead,
} from "@/features/wallet-analysis/server/trading-wallet-overview-service";
import {
  PositionObservationController,
  refreshCurrentPositionsForWallet,
} from "@/features/wallet-analysis/server/trader-observation-service";

type WriterDb = Parameters<typeof refreshCurrentPositionsForWallet>[0]["db"];

const walletIds: string[] = [];
const priceAssets: string[] = [];

async function seedWallet(suffix: string): Promise<{
  id: string;
  address: `0x${string}`;
}> {
  const address = `0x${suffix.padStart(40, "0")}` as `0x${string}`;
  const [wallet] = await getSeedDb()
    .insert(polyTraderWallets)
    .values({ walletAddress: address, kind: "cogni_wallet", label: suffix })
    .returning({ id: polyTraderWallets.id });
  if (!wallet) throw new Error("failed to seed wallet");
  walletIds.push(wallet.id);
  return { id: wallet.id, address };
}

async function xminOf(
  table: string,
  where: ReturnType<typeof sql>
): Promise<Record<string, string>> {
  const result = await getSeedDb().execute(
    sql`SELECT (fidelity || '|' || ts::text) AS k, xmin::text AS v FROM ${sql.raw(table)} WHERE ${where}`
  );
  const rows = (Array.isArray(result)
    ? result
    : (result as { rows: unknown[] }).rows) as { k: string; v: string }[];
  return Object.fromEntries(rows.map((row) => [row.k, row.v]));
}

afterAll(async () => {
  const db = getSeedDb();
  if (priceAssets.length > 0)
    await db
      .delete(polyMarketPriceHistory)
      .where(inArray(polyMarketPriceHistory.asset, priceAssets));
  if (walletIds.length > 0)
    await db
      .delete(polyTraderWallets)
      .where(inArray(polyTraderWallets.id, walletIds));
});

describe("P/L points write on change", () => {
  it("rewrites nothing for an identical series and keeps the series fresh with one heartbeat", async () => {
    const wallet = await seedWallet("7a01");
    const nowSec = Math.floor(Date.now() / 1_000);
    const day = 86_400;
    const points = [
      { t: nowSec - 3 * day, p: 10 },
      { t: nowSec - 2 * day, p: 11 },
      { t: nowSec - 1 * day, p: 12 },
    ];
    const client = { getUserPnl: vi.fn(async () => points) };
    const run = () =>
      fetchAndPersistTradingWalletPnlHistory({
        db: getSeedDb() as unknown as WriterDb,
        traderWalletId: wallet.id,
        walletAddress: wallet.address,
        client: client as never,
      });
    const where = sql`trader_wallet_id = ${wallet.id}::uuid AND fidelity = '1d'`;

    const first = await run();
    expect(first.written).toBe(first.inserted); // every row is new

    const before = await xminOf("poly_trader_user_pnl_points", where);
    const second = await run();
    expect(second.written).toBe(0); // nothing moved, nothing aged
    expect(await xminOf("poly_trader_user_pnl_points", where)).toEqual(before);

    // Age every row past the heartbeat. Only the newest row is stamped again.
    await getSeedDb()
      .update(polyTraderUserPnlPoints)
      .set({
        observedAt: new Date(Date.now() - PNL_HEARTBEAT_MS - 60_000),
      })
      .where(eq(polyTraderUserPnlPoints.traderWalletId, wallet.id));
    const aged = await xminOf("poly_trader_user_pnl_points", where);
    const third = await run();
    expect(third.written).toBe(2); // the newest bucket of each fidelity batch
    const after = await xminOf("poly_trader_user_pnl_points", where);
    const changedKeys = Object.keys(after).filter((k) => after[k] !== aged[k]);
    expect(changedKeys).toHaveLength(1);
    expect(changedKeys[0]).toBe(Object.keys(after).sort().at(-1));
  });

  it("answers stale only after the freshness window and writes a changed value", async () => {
    const wallet = await seedWallet("7a02");
    const nowSec = Math.floor(Date.now() / 1_000);
    let value = 5;
    const client = {
      getUserPnl: vi.fn(async () => [{ t: nowSec - 3_600, p: value }]),
    };
    const run = () =>
      fetchAndPersistTradingWalletPnlHistory({
        db: getSeedDb() as unknown as WriterDb,
        traderWalletId: wallet.id,
        walletAddress: wallet.address,
        client: client as never,
      });
    await run();
    const read = () =>
      getTradingWalletPnlHistoryRead({
        db: getSeedDb() as unknown as WriterDb,
        address: wallet.address,
        interval: "ALL",
      });
    expect((await read()).status).toBe("available");

    await getSeedDb()
      .update(polyTraderUserPnlPoints)
      .set({ observedAt: new Date(Date.now() - PNL_FRESHNESS_MS - 60_000) })
      .where(eq(polyTraderUserPnlPoints.traderWalletId, wallet.id));
    expect((await read()).status).toBe("stale");

    await run(); // flat value, aged row: heartbeat restores freshness
    expect((await read()).status).toBe("available");

    value = 6;
    const moved = await run();
    expect(moved.written).toBeGreaterThanOrEqual(1);
    const [row] = await getSeedDb()
      .select({ pnl: polyTraderUserPnlPoints.pnlUsdc })
      .from(polyTraderUserPnlPoints)
      .where(
        and(
          eq(polyTraderUserPnlPoints.traderWalletId, wallet.id),
          eq(polyTraderUserPnlPoints.fidelity, "1d")
        )
      );
    expect(Number(row?.pnl)).toBe(6);
  });
});

describe("price history writes on change", () => {
  it("keeps an unchanged bucket's row version and rewrites a moved one", async () => {
    const wallet = await seedWallet("7b01");
    const asset = `write-on-change-asset-${Date.now()}`;
    priceAssets.push(asset);
    await getSeedDb().insert(polyTraderCurrentPositions).values({
      traderWalletId: wallet.id,
      conditionId: `condition-${asset}`,
      tokenId: asset,
      shares: "1",
      costBasisUsdc: "1",
      currentValueUsdc: "1",
      avgPrice: "0.5",
      contentHash: "h",
    });
    const nowSec = Math.floor(Date.now() / 1_000);
    let price = 0.5;
    const clobClient = {
      // Other tests' leftover assets are polled too; give them no history.
      getPriceHistory: vi.fn(async (polled: string) =>
        polled === asset
          ? [
              { t: nowSec - 7_200, p: 0.4 },
              { t: nowSec - 3_600, p: price },
            ]
          : []
      ),
    };
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      child: vi.fn(),
    };
    logger.child.mockReturnValue(logger);
    const deps = {
      db: getSeedDb() as never,
      clobClient: clobClient as never,
      logger: logger as never,
      metrics: {} as never,
      concurrency: 1,
    } satisfies PriceHistoryTickDeps;
    const where = sql`asset = ${asset}`;

    await runPriceHistoryTick(deps);
    const before = await xminOf("poly_market_price_history", where);
    expect(Object.keys(before).length).toBeGreaterThanOrEqual(2);

    await runPriceHistoryTick(deps);
    expect(await xminOf("poly_market_price_history", where)).toEqual(before);

    price = 0.6;
    await runPriceHistoryTick(deps);
    const after = await xminOf("poly_market_price_history", where);
    const moved = Object.keys(after).filter((k) => after[k] !== before[k]);
    expect(moved).toHaveLength(2); // the moved bucket at both fidelities
    expect(moved.every((key) => key.includes("|"))).toBe(true);
    const [row] = await getSeedDb()
      .select({ price: polyMarketPriceHistory.price })
      .from(polyMarketPriceHistory)
      .where(
        and(
          eq(polyMarketPriceHistory.asset, asset),
          eq(polyMarketPriceHistory.fidelity, "1h"),
          eq(polyMarketPriceHistory.ts, new Date((nowSec - 3_600) * 1_000))
        )
      );
    expect(Number(row?.price)).toBeCloseTo(0.6, 8);
  });
});

function position(tokenId: string, overrides: Partial<PolymarketUserPosition> = {}): PolymarketUserPosition {
  return {
    proxyWallet: `0x${"f".repeat(40)}`,
    asset: tokenId,
    conditionId: `condition-${tokenId}`,
    size: 10,
    avgPrice: 0.4,
    initialValue: 4,
    currentValue: 5,
    cashPnl: 1,
    percentPnl: 25,
    totalBought: 4,
    realizedPnl: 0,
    percentRealizedPnl: 0,
    curPrice: 0.5,
    redeemable: false,
    mergeable: false,
    title: `market ${tokenId}`,
    slug: `market-${tokenId}`,
    icon: "",
    eventId: `event-${tokenId}`,
    eventSlug: `event-${tokenId}`,
    outcome: "Yes",
    outcomeIndex: 0,
    oppositeOutcome: "No",
    oppositeAsset: `${tokenId}9`,
    endDate: "2027-01-01",
    negativeRisk: false,
    ...overrides,
  };
}

/**
 * `chunk_id` set of the TOAST table behind `poly_trader_current_positions`.
 * Needs the admin role: the service role cannot read `pg_toast`.
 */
async function toastChunkIds(): Promise<string> {
  const adminUrl = process.env.TEST_POSTGRES_ADMIN_URL;
  if (!adminUrl) throw new Error("TEST_POSTGRES_ADMIN_URL not set");
  // The admin URL points at the default database; the tests run in another one.
  const adminUri = new URL(adminUrl);
  const serviceUrl = process.env.DATABASE_SERVICE_URL;
  if (!serviceUrl) throw new Error("DATABASE_SERVICE_URL not set");
  adminUri.pathname = new URL(serviceUrl).pathname;
  const admin = postgres(adminUri.toString(), { max: 1 });
  try {
    const [rel] = await admin<{ name: string }[]>`
      SELECT reltoastrelid::regclass::text AS name FROM pg_class
      WHERE oid = 'public.poly_trader_current_positions'::regclass`;
    const name = rel?.name;
    if (!name || name === "-") throw new Error("table has no TOAST relation");
    const [ids] = await admin<{ ids: string }[]>`
      SELECT COALESCE(string_agg(DISTINCT chunk_id::text, ','), '') AS ids
      FROM ${admin(name)}`;
    return ids?.ids ?? "";
  } finally {
    await admin.end({ timeout: 5 });
  }
}

describe("current positions write on change", () => {
  it("stamps an unchanged row every tick, rewrites only a moved mark, and keeps a terminal row inactive without a flap", async () => {
    const wallet = await seedWallet("7c01");
    let rows: PolymarketUserPosition[] = [
      position("7c101"),
      position("7c102", { redeemable: true, currentValue: 0, curPrice: 1 }),
    ];
    const client = {
      listUserPositions: vi.fn(async () => ({ rows, nextCursor: null })),
    } as unknown as PolymarketDataApiClient;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    let offset = 0;
    const tick = async () => {
      logger.info.mockClear();
      offset += 15 * 60_000; // each tick is past the poll floor and strictly later
      const result = await refreshCurrentPositionsForWallet({
        db: getSeedDb() as unknown as WriterDb,
        client,
        walletAddress: wallet.address,
        readPositionBalances: async () => [],
        positionControl: new PositionObservationController({
          now: () => Date.now() + offset,
        }),
        logger: logger as never,
      });
      expect(result.complete).toBe(true);
      const publish = logger.info.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .find((payload) => payload.event === "poly.trader.positions.publish");
      return {
        offered: Number(publish?.rows_offered),
        rewritten: Number(publish?.rows_rewritten),
        stamped: Number(publish?.rows_stamped),
      };
    };
    const read = async () =>
      getSeedDb()
        .select()
        .from(polyTraderCurrentPositions)
        .where(eq(polyTraderCurrentPositions.traderWalletId, wallet.id))
        .orderBy(polyTraderCurrentPositions.tokenId);

    const first = await tick();
    expect(first).toEqual({ offered: 2, rewritten: 2, stamped: 0 });
    const firstRows = await read();
    expect(firstRows.map((row) => row.active)).toEqual([true, false]);

    const second = await tick();
    expect(second).toEqual({ offered: 2, rewritten: 0, stamped: 2 });
    const secondRows = await read();
    expect(secondRows.map((row) => row.active)).toEqual([true, false]);
    for (const [i, row] of secondRows.entries()) {
      const before = firstRows[i];
      expect(row.raw).toEqual(before?.raw);
      expect(row.shares).toBe(before?.shares);
      expect(row.currentValueUsdc).toBe(before?.currentValueUsdc);
      expect(row.lastObservedAt.getTime()).toBeGreaterThan(
        before?.lastObservedAt.getTime() ?? 0
      );
    }

    // The recovery writer owns `raw.economicObservationV1`. A stamp keeps it.
    await getSeedDb().execute(
      sql`UPDATE poly_trader_current_positions
          SET raw = raw || '{"economicObservationV1": {"marker": 1}}'::jsonb
          WHERE trader_wallet_id = ${wallet.id}::uuid AND token_id = '7c101'`
    );
    const afterEnvelope = await tick();
    expect(afterEnvelope).toEqual({ offered: 2, rewritten: 0, stamped: 2 });
    expect((await read())[0]?.raw).toMatchObject({
      economicObservationV1: { marker: 1 },
    });

    rows = [position("7c101", { curPrice: 0.6, currentValue: 6 }), rows[1] as PolymarketUserPosition];
    const third = await tick();
    expect(third).toEqual({ offered: 2, rewritten: 1, stamped: 1 });
    const thirdRows = await read();
    expect(thirdRows[0]?.raw).toMatchObject({
      curPrice: 0.6,
      economicObservationV1: { marker: 1 },
    });
    expect(Number(thirdRows[0]?.currentValueUsdc)).toBe(6);
  });

  it("a stamp-only tick writes no new jsonb to TOAST; a changed payload does", async () => {
    const wallet = await seedWallet("7c02");
    // Incompressible text far over the 2 KB TOAST threshold.
    const bulk = randomBytes(12_000).toString("base64");
    let rows: PolymarketUserPosition[] = [
      position("7c201", { title: bulk }),
    ];
    const client = {
      listUserPositions: vi.fn(async () => ({ rows, nextCursor: null })),
    } as unknown as PolymarketDataApiClient;
    let offset = 0;
    const tick = async () => {
      offset += 15 * 60_000;
      const result = await refreshCurrentPositionsForWallet({
        db: getSeedDb() as unknown as WriterDb,
        client,
        walletAddress: wallet.address,
        readPositionBalances: async () => [],
        positionControl: new PositionObservationController({
          now: () => Date.now() + offset,
        }),
      });
      expect(result.complete).toBe(true);
    };

    await tick();
    const first = await toastChunkIds();
    expect(first).not.toBe("");
    await tick();
    expect(await toastChunkIds()).toBe(first);

    rows = [position("7c201", { title: bulk, curPrice: 0.7 })];
    await tick();
    expect(await toastChunkIds()).not.toBe(first);
  });
});
