// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/wallet-analysis/comparison-snapshot-service`
 * Purpose: Prove the persisted comparison read model (bug.5070): one statement
 *   serves every requested wallet, stale/old/invalid snapshots are handled
 *   explicitly, degraded computes are never persisted, the refresh runs on the
 *   background budget, and the route's cache layer answers snapshotted wallets
 *   WITHOUT running the live O(windowed buys) compute.
 * Scope: Unit — fake Db objects that render Drizzle SQL with `PgDialect`; the
 *   per-wallet compute is mocked. Real-Postgres behaviour of the upsert/lookup
 *   is covered by the component lane.
 * Invariants under test: EXACT_NOT_APPROXIMATE, NEVER_PERSIST_DEGRADED,
 *   PAYLOAD_VALIDATED_ON_READ (comparison-snapshot-service docstring),
 *   SNAPSHOT_FIRST (research-read-cache docstring).
 * Side-effects: none
 * Links: src/features/wallet-analysis/server/comparison-snapshot-service.ts, work/items/bug.5070
 * @internal
 */

import {
  PolyResearchTraderComparisonResponseSchema,
  type PolyResearchTraderComparisonTrader,
} from "@cogni/poly-node-contracts";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPARISON_SNAPSHOT_MAX_AGE_MS,
  COMPARISON_SNAPSHOT_STALE_WARNING_CODE,
  COMPARISON_SNAPSHOT_STALE_WARN_MS,
  isPersistableComparisonResult,
  listStaleComparisonSnapshotTargets,
  readComparisonSnapshots,
  refreshComparisonSnapshot,
  writeComparisonSnapshot,
} from "@/features/wallet-analysis/server/comparison-snapshot-service";
import { getTraderComparisonCached } from "@/features/wallet-analysis/server/research-read-cache";
import {
  buildTradeSizePnlFromBucketRows,
  computeTraderComparisonWallet,
  TRADER_COMPARISON_BUDGET_WARNING_CODE,
  type TraderComparisonWalletResult,
} from "@/features/wallet-analysis/server/trader-comparison-service";

vi.mock("@/shared/env/server-env", () => ({
  serverEnv: () => ({
    POLY_RESEARCH_WALLET_BUDGET_MS: 8_000,
    POLY_RESEARCH_PREWARM_BUDGET_MS: 45_000,
  }),
}));

vi.mock(
  "@/features/wallet-analysis/server/trader-comparison-service",
  async () => {
    const actual = await vi.importActual<
      typeof import("@/features/wallet-analysis/server/trader-comparison-service")
    >("@/features/wallet-analysis/server/trader-comparison-service");
    return { ...actual, computeTraderComparisonWallet: vi.fn() };
  }
);

const computeMock = vi.mocked(computeTraderComparisonWallet);

const RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const SWISSTONY = "0x204f72f35326db932158cba6adff0b9a1da95e14";
const NOW = new Date("2026-12-01T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

function trader(address: string): PolyResearchTraderComparisonTrader {
  return {
    address: address as `0x${string}`,
    label: "stored",
    isObserved: true,
    traderKind: "copy_target",
    interval: "1W",
    observedSince: null,
    lastObservedAt: null,
    observationStatus: null,
    pnl: { usdc: null, history: [] },
    trades: {
      count: 3,
      buyCount: 2,
      sellCount: 1,
      notionalUsdc: 30,
      buyUsdc: 20,
      sellUsdc: 10,
      marketCount: 1,
    },
    tradeSizePnl: buildTradeSizePnlFromBucketRows([]),
  };
}

function payloadFor(address: string) {
  return { trader: trader(address), warnings: [] };
}

type Recorded = { sql: string; params: unknown[] };

function fakeDb(rowsFor: (sqlText: string) => unknown[]) {
  const statements: Recorded[] = [];
  const db = {
    execute: async (statement: Parameters<PgDialect["sqlToQuery"]>[0]) => {
      const rendered = new PgDialect().sqlToQuery(statement);
      statements.push({ sql: rendered.sql, params: rendered.params });
      return rowsFor(rendered.sql);
    },
  };
  return { db: db as never, statements };
}

function result(
  address: string,
  overrides: Partial<TraderComparisonWalletResult> = {}
): TraderComparisonWalletResult {
  return {
    address: address as `0x${string}`,
    capturedAt: NOW.toISOString(),
    trader: trader(address),
    warnings: [],
    ...overrides,
  };
}

describe("readComparisonSnapshots", () => {
  it("answers every requested wallet from ONE statement and returns the saved trader unchanged", async () => {
    const { db, statements } = fakeDb(() => [
      {
        wallet_address: RN1,
        payload: payloadFor(RN1),
        computed_at: minutesAgo(5),
      },
      {
        wallet_address: SWISSTONY,
        payload: payloadFor(SWISSTONY),
        computed_at: minutesAgo(8).toISOString(),
      },
    ]);
    const map = await readComparisonSnapshots(
      db,
      [RN1.toUpperCase().replace("0X", "0x"), SWISSTONY],
      "1W",
      { now: NOW }
    );

    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toContain("poly_research_comparison_snapshots");
    expect(statements[0]?.params).toEqual(
      expect.arrayContaining(["1W", RN1, SWISSTONY])
    );
    expect([...map.keys()].sort()).toEqual([RN1, SWISSTONY].sort());
    const rn1 = map.get(RN1);
    expect(rn1?.trader).toEqual(trader(RN1));
    expect(rn1?.capturedAt).toBe(minutesAgo(5).toISOString());
    expect(rn1?.warnings).toEqual([]);
  });

  it("serves an old snapshot with an explicit stale warning, and refuses one past the max age", async () => {
    const { db } = fakeDb(() => [
      {
        wallet_address: RN1,
        payload: payloadFor(RN1),
        computed_at: new Date(
          NOW.getTime() - COMPARISON_SNAPSHOT_STALE_WARN_MS - 60_000
        ),
      },
      {
        wallet_address: SWISSTONY,
        payload: payloadFor(SWISSTONY),
        computed_at: new Date(
          NOW.getTime() - COMPARISON_SNAPSHOT_MAX_AGE_MS - 60_000
        ),
      },
    ]);
    const map = await readComparisonSnapshots(db, [RN1, SWISSTONY], "ALL", {
      now: NOW,
    });
    expect(map.get(RN1)?.warnings).toContainEqual(
      expect.objectContaining({
        wallet: RN1,
        code: COMPARISON_SNAPSHOT_STALE_WARNING_CODE,
      })
    );
    expect(map.has(SWISSTONY)).toBe(false);
  });

  it("treats an unparseable payload as a miss, never serves it", async () => {
    const { db } = fakeDb(() => [
      {
        wallet_address: RN1,
        payload: { trader: { address: RN1 }, warnings: [] },
        computed_at: minutesAgo(1),
      },
    ]);
    const map = await readComparisonSnapshots(db, [RN1], "1D", { now: NOW });
    expect(map.size).toBe(0);
  });

  it("issues no statement for an empty wallet list", async () => {
    const { db, statements } = fakeDb(() => []);
    expect((await readComparisonSnapshots(db, [], "1D")).size).toBe(0);
    expect(statements).toHaveLength(0);
  });
});

describe("writeComparisonSnapshot / isPersistableComparisonResult", () => {
  it("never persists a budget-degraded or trader-less result", async () => {
    const { db, statements } = fakeDb(() => []);
    const degraded = result(RN1, {
      trader: null,
      warnings: [
        { wallet: RN1 as `0x${string}`, code: TRADER_COMPARISON_BUDGET_WARNING_CODE, message: "x" },
      ],
    });
    expect(isPersistableComparisonResult(degraded)).toBe(false);
    expect(await writeComparisonSnapshot(db, degraded, "1M", 10)).toBe(false);
    expect(statements).toHaveLength(0);
  });

  it("upserts the contract-shaped payload keyed by (wallet, interval)", async () => {
    const { db, statements } = fakeDb(() => [{ written: 1 }]);
    const ok = await writeComparisonSnapshot(db, result(RN1), "1M", 1234.4);
    expect(ok).toBe(true);
    const statement = statements[0];
    expect(statement?.sql).toContain("INSERT INTO poly_research_comparison_snapshots");
    expect(statement?.sql).toContain("ON CONFLICT (trader_wallet_id, interval) DO UPDATE");
    const jsonParam = statement?.params.find(
      (p) => typeof p === "string" && p.startsWith('{"trader"')
    ) as string;
    expect(JSON.parse(jsonParam).trader.address).toBe(RN1);
    expect(statement?.params).toEqual(
      expect.arrayContaining(["1M", NOW.toISOString(), 1234, RN1])
    );
  });

  it("reports false for a wallet that is not an observed research wallet (no row inserted)", async () => {
    const { db } = fakeDb(() => []);
    expect(await writeComparisonSnapshot(db, result(RN1), "1D", 5)).toBe(false);
  });
});

describe("listStaleComparisonSnapshotTargets", () => {
  it("selects missing/old (wallet, interval) pairs for the fixed wallets and Cogni wallets, missing first", async () => {
    const { db, statements } = fakeDb(() => [
      { wallet_address: RN1, interval: "1D" },
      { wallet_address: SWISSTONY, interval: "ALL" },
    ]);
    const targets = await listStaleComparisonSnapshotTargets(db, {
      fixedAddresses: [RN1.toUpperCase().replace("0X", "0x"), SWISSTONY],
      refreshAfterMs: 600_000,
      now: NOW,
    });
    expect(targets).toEqual([
      { address: RN1, interval: "1D" },
      { address: SWISSTONY, interval: "ALL" },
    ]);
    const sqlText = statements[0]?.sql ?? "";
    expect(sqlText).toContain("w.kind = 'cogni_wallet'");
    expect(sqlText).toContain("s.computed_at IS NULL OR s.computed_at <");
    expect(sqlText).toContain("ORDER BY");
    expect(statements[0]?.params).toEqual(
      expect.arrayContaining([
        RN1,
        SWISSTONY,
        "1D",
        "1W",
        "1M",
        "ALL",
        new Date(NOW.getTime() - 600_000).toISOString(),
      ])
    );
  });
});

describe("refreshComparisonSnapshot", () => {
  beforeEach(() => {
    computeMock.mockReset();
  });

  it("computes on the background budget and persists a complete result", async () => {
    computeMock.mockResolvedValue(result(RN1));
    const { db, statements } = fakeDb(() => [{ written: 1 }]);
    const outcome = await refreshComparisonSnapshot(db, RN1, "ALL");
    expect(computeMock).toHaveBeenCalledWith(db, RN1, "ALL", {
      perWalletBudgetMs: 45_000,
    });
    expect(outcome.status).toBe("written");
    expect(statements).toHaveLength(1);
  });

  it("does not persist (and keeps the previous snapshot) when the compute degraded", async () => {
    computeMock.mockResolvedValue(
      result(RN1, {
        trader: null,
        warnings: [
          { wallet: RN1 as `0x${string}`, code: TRADER_COMPARISON_BUDGET_WARNING_CODE, message: "x" },
        ],
      })
    );
    const { db, statements } = fakeDb(() => []);
    const outcome = await refreshComparisonSnapshot(db, RN1, "ALL");
    expect(outcome).toMatchObject({
      status: "not_persisted",
      reason: TRADER_COMPARISON_BUDGET_WARNING_CODE,
    });
    expect(statements).toHaveLength(0);
  });
});

describe("getTraderComparisonCached SNAPSHOT_FIRST", () => {
  beforeEach(() => {
    computeMock.mockReset();
  });

  it("serves a snapshotted wallet without running the live compute, and computes only the miss", async () => {
    computeMock.mockImplementation(async (_db, address) =>
      result(address, { capturedAt: NOW.toISOString() })
    );
    const { db, statements } = fakeDb((sqlText) =>
      sqlText.includes("poly_research_comparison_snapshots")
        ? [
            {
              wallet_address: RN1,
              payload: payloadFor(RN1),
              computed_at: new Date(),
            },
          ]
        : []
    );
    const response = await getTraderComparisonCached(
      db,
      [
        { address: RN1, label: "RN1" },
        { address: "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296", label: "you" },
      ],
      "1M"
    );

    // One snapshot lookup for both wallets; only the un-snapshotted wallet computes live.
    expect(
      statements.filter((s) => s.sql.includes("poly_research_comparison_snapshots"))
    ).toHaveLength(1);
    expect(computeMock).toHaveBeenCalledTimes(1);
    expect(computeMock.mock.calls[0]?.[1]).toBe(
      "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296"
    );
    expect(response.traders.map((t) => t.label)).toEqual(["RN1", "you"]);
    expect(response.traders).toHaveLength(2);
    expect(() =>
      PolyResearchTraderComparisonResponseSchema.parse(response)
    ).not.toThrow();
  });

  it("falls back to the live compute when the snapshot read fails", async () => {
    computeMock.mockImplementation(async (_db, address) => result(address));
    const db = {
      execute: async () => {
        throw new Error("relation does not exist");
      },
    } as never;
    const response = await getTraderComparisonCached(
      db,
      [{ address: "0x1111111111111111111111111111111111111111" }],
      "1D"
    );
    expect(computeMock).toHaveBeenCalledTimes(1);
    expect(response.traders).toHaveLength(1);
  });
});
