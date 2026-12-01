// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/wallet-analysis/research-bounded-reads-sql`
 * Purpose: Pin the SHAPE of the bounded research reads behind trader-comparison and
 *   target-overlap (bug.5070): condition/pair-driven rollup probes, one statement on one
 *   connection, no unscoped lifetime aggregate on the overlap path.
 * Scope: Unit — renders Drizzle SQL with `PgDialect` and drives the services with fake Db
 *   objects. Row-for-row output parity against Postgres lives in the component lane
 *   (`tests/component/db/fill-rollup-read-parity.int.test.ts`).
 * Invariants under test: BOUNDED_BY_LIVE_PAIRS (target-overlap-service), CONDITION_PUSHDOWN /
 *   ONE_CONNECTION (trader-comparison-service), READERS_ADD_THE_TAIL (fill-rollup-service).
 * Side-effects: none
 * Links: src/features/wallet-analysis/server/target-overlap-service.ts, work/items/bug.5070
 * @internal
 */

import { PolyResearchTargetOverlapResponseSchema } from "@cogni/poly-node-contracts";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  lifetimeFillFlowsForConditionsSelect,
  windowedFillVolumeForPairsSelect,
} from "@/features/wallet-analysis/server/fill-rollup-service";
import { getTargetOverlapSlice } from "@/features/wallet-analysis/server/target-overlap-service";

const RN1_ID = "11111111-1111-4111-8111-111111111111";
const SWISS_ID = "22222222-2222-4222-8222-222222222222";
const RN1 = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const SWISSTONY = "0x204f72f35326db932158cba6adff0b9a1da95e14";

const render = (fragment: ReturnType<typeof sql>) =>
  new PgDialect().sqlToQuery(fragment);

describe("windowedFillVolumeForPairsSelect", () => {
  it("probes the rollup primary key per (wallet, condition) pair and adds boundary + tail fills", () => {
    const query = render(
      windowedFillVolumeForPairsSelect({
        pairs: sql`wallet_markets`,
        walletIds: [RN1_ID, SWISS_ID],
        windowStartIso: "2026-11-24T13:30:00.000Z",
      })
    );
    // Rolled days: driven by the pairs, one PK range per pair.
    expect(query.sql).toContain("FROM wallet_markets pr");
    expect(query.sql).toContain("CROSS JOIN LATERAL");
    expect(query.sql).toContain("r.trader_wallet_id = pr.wallet_id");
    expect(query.sql).toContain("r.condition_id = pr.condition_id");
    // Boundary-day fragment and unrolled tail stay joined to the pairs.
    expect(query.sql.match(/JOIN wallet_markets pr/g)).toHaveLength(2);
    expect(query.sql).toContain("poly_trader_fill_rollup_cursors");
    expect(query.sql).toContain("(f.created_at, f.id) >");
    // Window split: first full UTC day after the mid-day start.
    expect(query.params).toEqual(
      expect.arrayContaining(["2026-11-25", "2026-11-25T00:00:00.000Z"])
    );
  });

  it("never emits the unscoped per-(wallet, condition, token) lifetime aggregate", () => {
    const query = render(
      windowedFillVolumeForPairsSelect({
        pairs: sql`wallet_markets`,
        walletIds: [RN1_ID, SWISS_ID],
        windowStartIso: "1970-01-01T00:00:00.000Z",
      })
    );
    expect(query.sql).not.toContain("GROUP BY parts.trader_wallet_id, parts.condition_id, parts.token_id");
    expect(query.sql).toContain("GROUP BY parts.wallet_id, parts.condition_id");
  });
});

describe("lifetimeFillFlowsForConditionsSelect", () => {
  it("probes rollup rows per windowed condition and adds the unrolled tail for the same conditions", () => {
    const query = render(
      lifetimeFillFlowsForConditionsSelect({
        conditions: sql`buy_conditions`,
        walletId: RN1_ID,
      })
    );
    expect(query.sql).toContain("FROM buy_conditions bc");
    expect(query.sql).toContain("CROSS JOIN LATERAL");
    expect(query.sql).toContain("r.condition_id = bc.condition_id");
    expect(query.sql).toContain("f.condition_id IN (SELECT bc.condition_id FROM buy_conditions bc)");
    expect(query.sql).toContain("poly_trader_fill_rollup_cursors");
    // The columns the size/P-L histogram reads.
    for (const column of [
      "buy_count",
      "buy_usdc",
      "sell_usdc",
      "buy_shares",
      "sell_shares",
      "first_buy_observed_at",
    ]) {
      expect(query.sql).toContain(`AS ${column}`);
    }
    expect(query.params).toContain(RN1_ID);
  });
});

type Recorded = { sql: string; params: unknown[] };

/** A Db that records every statement and answers the wallet lookup + aggregate. */
function recordingDb(aggregateRows: unknown[]) {
  const statements: Recorded[] = [];
  let transactions = 0;
  const tx = {
    select: () => ({
      from: () => ({
        where: async () => [
          { id: RN1_ID, walletAddress: RN1 },
          { id: SWISS_ID, walletAddress: SWISSTONY },
        ],
      }),
    }),
    execute: async (statement: Parameters<typeof render>[0]) => {
      const rendered = render(statement);
      statements.push({ sql: rendered.sql, params: rendered.params });
      return rendered.sql.includes("wallet_markets") ? aggregateRows : [];
    },
  };
  const db = {
    transaction: async (fn: (value: typeof tx) => Promise<unknown>) => {
      transactions += 1;
      return fn(tx);
    },
  };
  return { db: db as never, statements, transactionCount: () => transactions };
}

describe("getTargetOverlapSlice (bug.5070)", () => {
  it.each(["1D", "1W", "1M", "ALL"] as const)(
    "%s is one transaction with one aggregate statement driven by live pairs",
    async (interval) => {
      const { db, statements, transactionCount } = recordingDb([]);
      const overlap = await getTargetOverlapSlice(db, interval);

      expect(transactionCount()).toBe(1);
      const aggregates = statements.filter((s) =>
        s.sql.includes("wallet_markets")
      );
      expect(aggregates).toHaveLength(1);
      const aggregate = aggregates[0]?.sql ?? "";
      expect(aggregate).toContain("CROSS JOIN LATERAL");
      expect(aggregate).not.toContain("flows AS (");
      // Both wallets resolved from the single lookup.
      expect(overlap.wallets.rn1.observed).toBe(true);
      expect(overlap.wallets.swisstony.observed).toBe(true);
      expect(overlap.window).toBe(interval);
      expect(() =>
        PolyResearchTargetOverlapResponseSchema.parse(overlap)
      ).not.toThrow();
    }
  );

  it("maps aggregate rows into the contract buckets unchanged", async () => {
    const { db } = recordingDb([
      {
        bucket: "shared",
        market_count: "3",
        position_count: "6",
        current_value_usdc: "120.5",
        fill_volume_usdc: "900",
        rn1_market_count: "3",
        rn1_position_count: "3",
        rn1_current_value_usdc: "100",
        rn1_fill_volume_usdc: "600",
        swisstony_market_count: "3",
        swisstony_position_count: "3",
        swisstony_current_value_usdc: "20.5",
        swisstony_fill_volume_usdc: "300",
      },
    ]);
    const overlap = await getTargetOverlapSlice(db, "1M");
    const shared = overlap.buckets.find((b) => b.key === "shared");
    expect(shared).toMatchObject({
      marketCount: 3,
      positionCount: 6,
      currentValueUsdc: 120.5,
      fillVolumeUsdc: 900,
      rn1: { marketCount: 3, fillVolumeUsdc: 600 },
      swisstony: { marketCount: 3, fillVolumeUsdc: 300 },
    });
    expect(overlap.buckets.find((b) => b.key === "rn1_only")?.marketCount).toBe(0);
  });
});
