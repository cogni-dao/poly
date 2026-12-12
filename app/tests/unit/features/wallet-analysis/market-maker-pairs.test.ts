// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Market-maker pair accounting (task.1791071065): the pure pairing math against
 * the reference oracle `app/scripts/market-maker-pairs.mjs` on boundary cases,
 * the probe-and-drop page composer, and the SQL the read sends.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

// The reference oracle (PR #451). Parity with it is the point of this suite.
import { pairAccounting as oraclePairAccounting } from "../../../../scripts/market-maker-pairs.mjs";
import {
  type MarketMakerLedgerFill,
  pairAccountingFromFills,
} from "@/features/wallet-analysis/server/market-maker-pairs";
import {
  composeMarketMakerLegs,
  DEFAULT_WINDOW_DAYS,
  marketMakerPairLegsSelect,
  marketMakerPairsWindow,
  type RawMarketMakerLegRow,
} from "@/features/wallet-analysis/server/market-maker-pairs-read";

const COND_A = `0x${"a".repeat(64)}`;
const COND_B = `0x${"b".repeat(64)}`;
const market = (condition: string) => `prediction-market:polymarket:${condition}`;

function fill(
  condition: string,
  token: string,
  price: number,
  shares: number,
  observedAt: string,
  fees: number | null = 0,
): MarketMakerLedgerFill {
  return {
    condition_id: condition,
    market_id: market(condition),
    token_id: token,
    outcome: token === "tA" || token === "tC" ? "Yes" : "No",
    price,
    shares,
    fees,
    observed_at: observedAt,
  };
}

/** The same fills as the oracle reads them: Data API `/v2/activity` TRADE rows. */
function asOracleActivity(fills: readonly MarketMakerLedgerFill[]) {
  return fills.map((f) => ({
    type: "TRADE",
    side: "BUY",
    condition_id: f.condition_id,
    token_id: f.token_id,
    outcome: f.outcome,
    size: f.shares,
    price: f.price,
    timestamp: Date.parse(f.observed_at) / 1000,
  }));
}

function expectOracleParity(
  fills: readonly MarketMakerLedgerFill[],
  extraActivity: readonly Record<string, unknown>[] = [],
) {
  const ours = pairAccountingFromFills(fills);
  // The oracle assigns `unmatched_share_of_cost` after building its summary,
  // so its inferred type misses that key; read it through a widened shape.
  const oracle = oraclePairAccounting([
    ...asOracleActivity(fills),
    ...extraActivity,
  ]) as unknown as {
    summary: Record<string, number | null>;
    rows: Array<Record<string, unknown> & { condition_id: string }>;
  };
  expect(ours.summary.pairs).toBeCloseTo(oracle.summary.pairs as number, 12);
  expect(ours.summary.median_pair_cost).toEqual(oracle.summary.median_pair_cost);
  expect(ours.summary.total_cost).toBeCloseTo(
    oracle.summary.total_cost as number,
    12,
  );
  expect(ours.summary.unmatched_cost).toBeCloseTo(
    oracle.summary.unmatched_cost as number,
    12,
  );
  expect(ours.summary.unmatched_share_of_cost).toEqual(
    oracle.summary.unmatched_share_of_cost,
  );
  expect(ours.summary.conditions_with_both_legs).toBe(
    oracle.summary.conditions_with_both_legs,
  );
  const byId = new Map(oracle.rows.map((row) => [row.condition_id, row]));
  expect(ours.conditions.map((row) => row.condition_id)).toEqual(
    oracle.rows.map((row) => row.condition_id),
  );
  for (const row of ours.conditions) {
    const o: Record<string, unknown> = byId.get(row.condition_id) ?? {};
    expect(row.pairs).toBeCloseTo(o.pairs as number, 12);
    expect(row.pair_cost).toEqual(o.pair_cost);
    expect(row.pair_edge_cents).toEqual(o.pair_edge_cents);
    expect(row.unmatched_shares).toBeCloseTo(o.unmatched_shares as number, 12);
    expect(row.unmatched_cost).toBeCloseTo(o.unmatched_cost as number, 12);
    expect(row.unmatched_share_of_cost).toEqual(o.unmatched_share_of_cost);
    expect(row.total_cost).toBeCloseTo(o.total_cost as number, 12);
  }
  return ours;
}

describe("pairAccounting (oracle parity on boundary cases)", () => {
  it("zero fills: no conditions, null median and shares, zero totals and fees", () => {
    const r = expectOracleParity([]);
    expect(r.conditions).toEqual([]);
    expect(r.summary).toMatchObject({
      conditions: 0,
      conditions_with_both_legs: 0,
      fills: 0,
      pairs: 0,
      median_pair_cost: null,
      total_cost: 0,
      unmatched_cost: 0,
      unmatched_share_of_cost: null,
      fees_usdc: 0,
      fills_missing_fees: 0,
    });
  });

  it("one leg only: no pairs, null pair cost, all cost unmatched", () => {
    const r = expectOracleParity([
      fill(COND_A, "tA", 0.4, 5, "2026-12-11T01:00:00.000Z"),
      fill(COND_A, "tA", 0.42, 5, "2026-12-11T01:01:00.000Z"),
    ]);
    const row = r.conditions[0];
    expect(row?.legs).toHaveLength(1);
    expect(row?.pairs).toBe(0);
    expect(row?.pair_cost).toBeNull();
    expect(row?.pair_edge_cents).toBeNull();
    expect(row?.unmatched_shares).toBe(10);
    expect(row?.unmatched_cost).toBeCloseTo(4.1, 12);
    expect(row?.unmatched_share_of_cost).toBeCloseTo(1, 12);
    expect(r.summary.median_pair_cost).toBeNull();
    expect(r.summary.conditions_with_both_legs).toBe(0);
  });

  it("equal legs: every share pairs, unmatched is zero, edge in cents", () => {
    const r = expectOracleParity([
      fill(COND_A, "tA", 0.48, 5, "2026-12-11T01:00:00.000Z"),
      fill(COND_A, "tB", 0.5, 5, "2026-12-11T01:00:30.000Z"),
    ]);
    const row = r.conditions[0];
    expect(row?.pairs).toBe(5);
    expect(row?.pair_cost).toBeCloseTo(0.98, 12);
    expect(row?.pair_edge_cents).toBeCloseTo(2, 9);
    expect(row?.unmatched_shares).toBe(0);
    expect(row?.unmatched_cost).toBe(0);
    expect(row?.unmatched_share_of_cost).toBe(0);
    expect(row?.total_cost).toBeCloseTo(4.9, 12);
  });

  it("unequal legs: pairs = lighter leg, unmatched costed at the heavier leg's VWAP", () => {
    const r = expectOracleParity([
      fill(COND_A, "tA", 0.4, 10, "2026-12-11T01:00:00.000Z"),
      fill(COND_A, "tA", 0.5, 10, "2026-12-11T01:02:00.000Z"),
      fill(COND_A, "tB", 0.52, 5, "2026-12-11T01:01:00.000Z"),
    ]);
    const row = r.conditions[0];
    expect(row?.legs.map((leg) => leg.token_id)).toEqual(["tA", "tB"]);
    expect(row?.legs[0]?.vwap).toBeCloseTo(0.45, 12);
    expect(row?.pairs).toBe(5);
    expect(row?.pair_cost).toBeCloseTo(0.97, 12);
    expect(row?.unmatched_shares).toBe(15);
    expect(row?.unmatched_cost).toBeCloseTo(6.75, 12);
    expect(row?.total_cost).toBeCloseTo(11.6, 12);
    expect(row?.unmatched_share_of_cost).toBeCloseTo(6.75 / 11.6, 12);
  });

  it("zero shares: a leg without shares has a null VWAP and no pair cost", () => {
    const r = expectOracleParity([
      fill(COND_A, "tA", 0.4, 5, "2026-12-11T01:00:00.000Z"),
      fill(COND_A, "tB", 0.55, 0, "2026-12-11T01:00:10.000Z"),
    ]);
    const row = r.conditions[0];
    expect(row?.legs[1]?.vwap).toBeNull();
    expect(row?.pairs).toBe(0);
    expect(row?.pair_cost).toBeNull();
    expect(row?.unmatched_shares).toBe(5);
  });

  it("summary median is the oracle's upper median, newest condition first", () => {
    const r = expectOracleParity([
      fill(COND_A, "tA", 0.49, 5, "2026-12-11T01:00:00.000Z"),
      fill(COND_A, "tB", 0.5, 5, "2026-12-11T01:00:00.000Z"),
      fill(COND_B, "tC", 0.47, 5, "2026-12-11T03:00:00.000Z"),
      fill(COND_B, "tD", 0.5, 5, "2026-12-11T03:00:00.000Z"),
    ]);
    expect(r.conditions.map((row) => row.condition_id)).toEqual([COND_B, COND_A]);
    // Sorted [0.97, 0.99]; floor(2 / 2) = 1 → 0.99.
    expect(r.summary.median_pair_cost).toBeCloseTo(0.99, 12);
    expect(r.summary.pairs).toBe(10);
    expect(r.summary.fills).toBe(4);
  });

  it("oracle counts only BUY TRADE activity: SELL, REDEEM and MERGE rows change nothing", () => {
    const fills = [
      fill(COND_A, "tA", 0.48, 5, "2026-12-11T01:00:00.000Z"),
      fill(COND_A, "tB", 0.5, 5, "2026-12-11T01:00:30.000Z"),
    ];
    const at = Date.parse("2026-12-11T02:00:00.000Z") / 1000;
    const r = expectOracleParity(fills, [
      { type: "TRADE", side: "SELL", condition_id: COND_A, token_id: "tA", size: 5, price: 0.7, timestamp: at },
      { type: "REDEEM", side: "", condition_id: COND_A, token_id: null, size: 5, price: null, timestamp: at },
      { type: "MERGE", side: null, condition_id: COND_A, size: 5, timestamp: at },
    ]);
    expect(r.conditions[0]?.pairs).toBe(5);
    expect(r.conditions[0]?.pair_cost).toBeCloseTo(0.98, 12);
  });

  it("fees: an unrecorded fee makes the leg, condition and summary fees null, never 0", () => {
    const r = pairAccountingFromFills([
      fill(COND_A, "tA", 0.48, 5, "2026-12-11T01:00:00.000Z", 0.01),
      fill(COND_A, "tB", 0.5, 5, "2026-12-11T01:00:00.000Z", null),
      fill(COND_B, "tC", 0.48, 5, "2026-12-11T02:00:00.000Z", 0),
      fill(COND_B, "tD", 0.5, 5, "2026-12-11T02:00:00.000Z", 0.02),
    ]);
    const a = r.conditions.find((row) => row.condition_id === COND_A);
    const b = r.conditions.find((row) => row.condition_id === COND_B);
    expect(a?.legs.find((leg) => leg.token_id === "tA")?.fees_usdc).toBeCloseTo(
      0.01,
      12,
    );
    expect(a?.legs.find((leg) => leg.token_id === "tB")?.fees_usdc).toBeNull();
    expect(a?.fees_usdc).toBeNull();
    expect(a?.fills_missing_fees).toBe(1);
    // A condition with every fee recorded still sums, including a real 0.
    expect(b?.fees_usdc).toBeCloseTo(0.02, 12);
    expect(b?.fills_missing_fees).toBe(0);
    expect(r.summary.fees_usdc).toBeNull();
    expect(r.summary.fills_missing_fees).toBe(1);
    // Fees never enter pair cost or total cost (oracle parity).
    expect(a?.total_cost).toBeCloseTo(4.9, 12);
  });

  it("fees: every fee recorded sums at every level", () => {
    const r = pairAccountingFromFills([
      fill(COND_A, "tA", 0.48, 5, "2026-12-11T01:00:00.000Z", 0),
      fill(COND_A, "tB", 0.5, 5, "2026-12-11T01:00:00.000Z", 0),
    ]);
    expect(r.conditions[0]?.fees_usdc).toBe(0);
    expect(r.summary.fees_usdc).toBe(0);
    expect(r.summary.fills_missing_fees).toBe(0);
  });
});

describe("composeMarketMakerLegs", () => {
  const raw = (
    condition: string,
    token: string,
    fees: string | null = "0",
  ): RawMarketMakerLegRow => ({
    condition_id: condition,
    market_id: market(condition),
    token_id: token,
    outcome: "Yes",
    fills: "2",
    shares: "10.00000000",
    cost: "4.80000000",
    fees_usdc: fees,
    fills_missing_fees: fees === null ? 2 : 0,
    first_order: "2026-12-11T01:00:00.000Z",
    last_order: new Date("2026-12-11T01:05:00.000Z"),
  });

  it("keeps `limit` conditions, drops the probe, and flags truncation", () => {
    const { legs, truncated } = composeMarketMakerLegs(
      [
        raw(COND_B, "tC"),
        raw(COND_B, "tD", null),
        raw(COND_A, "tA"),
        raw(COND_A, "tB"),
      ],
      1,
    );
    expect(truncated).toBe(true);
    expect(legs.map((leg) => leg.token_id)).toEqual(["tC", "tD"]);
    expect(legs[0]).toMatchObject({
      condition_id: COND_B,
      fills: 2,
      shares: 10,
      cost: 4.8,
      fees_usdc: 0,
      last_order: "2026-12-11T01:05:00.000Z",
    });
    expect(legs[1]).toMatchObject({ fees_usdc: null, fills_missing_fees: 2 });
  });

  it("is not truncated when every condition fits", () => {
    expect(
      composeMarketMakerLegs([raw(COND_A, "tA")], 1).truncated,
    ).toBe(false);
  });
});

describe("marketMakerPairsWindow", () => {
  const now = new Date("2026-12-12T00:00:00.000Z");

  it(`defaults since to ${DEFAULT_WINDOW_DAYS} days before the read`, () => {
    expect(marketMakerPairsWindow({}, now)).toEqual({
      since: "2026-12-05T00:00:00.000Z",
      until: undefined,
    });
  });

  it("keeps the caller's window", () => {
    expect(
      marketMakerPairsWindow(
        { since: "2026-12-01T00:00:00.000Z", until: "2026-12-02T00:00:00.000Z" },
        now,
      ),
    ).toEqual({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-02T00:00:00.000Z",
    });
  });
});

describe("marketMakerPairLegsSelect", () => {
  const dialect = new PgDialect();
  const ACCOUNT = "9d6b6c9e-6a3b-4b36-8a2e-2f6f9c7d1a01";

  it("filters account, algorithm, realized BUY shares (any status), and bounds by condition count", () => {
    const { sql: text, params } = dialect.sqlToQuery(
      marketMakerPairLegsSelect({
        accountId: ACCOUNT,
        conditionId: undefined,
        since: "2026-12-05T00:00:00.000Z",
        until: undefined,
        limit: 50,
      }),
    );
    expect(text).toContain('"poly_copy_trade_fills"."billing_account_id" = $1');
    expect(params[0]).toBe(ACCOUNT);
    expect(params).toContain("poly.market-maker.two-sided");
    // Realized shares decide, not status: an `open` row can hold a partial fill.
    expect(text).not.toContain('"poly_copy_trade_fills"."status"');
    expect(text).toContain('"poly_copy_trade_fills"."shares" > 0');
    expect(text).toContain('"poly_copy_trade_fills"."price" IS NOT NULL');
    expect(text).toContain("->>'side' = 'BUY'");
    // One grouping key: the bare, lower-case condition id.
    expect(text).toContain(
      "regexp_replace(lower(\"poly_copy_trade_fills\".\"market_id\"), '^prediction-market:polymarket:', '') AS condition_id",
    );
    expect(text).toContain("GROUP BY 1,");
    expect(text).toContain(
      'sum("poly_copy_trade_fills"."price" * "poly_copy_trade_fills"."shares")',
    );
    // Unknown fees stay unknown in SQL too.
    expect(text).toContain(
      'CASE WHEN count(*) FILTER (WHERE "poly_copy_trade_fills"."fees_usdc" IS NULL) > 0 THEN NULL',
    );
    // limit + 1 probe on conditions, never a LIMIT on raw fills.
    expect(params).toContain(51);
    expect(text.match(/LIMIT/g)).toHaveLength(1);
    // The window start is always bound.
    expect(text).toContain('"poly_copy_trade_fills"."observed_at" >=');
    expect(params).toContain("2026-12-05T00:00:00.000Z");
    expect(text).not.toContain('"poly_copy_trade_fills"."observed_at" <=');
  });

  it("adds the condition suffix match and the window only when asked", () => {
    const { sql: text, params } = dialect.sqlToQuery(
      marketMakerPairLegsSelect({
        accountId: ACCOUNT,
        conditionId: COND_A.toUpperCase().replace("0X", "0x"),
        since: "2026-12-11T00:00:00.000Z",
        until: "2026-12-12T00:00:00.000Z",
        limit: 1,
      }),
    );
    expect(text).toContain(
      "regexp_replace(lower(\"poly_copy_trade_fills\".\"market_id\"), '^prediction-market:polymarket:', '') = $",
    );
    expect(params).toContain(COND_A);
    expect(text).toContain('"poly_copy_trade_fills"."observed_at" >=');
    expect(text).toContain('"poly_copy_trade_fills"."observed_at" <=');
    expect(params).toEqual(
      expect.arrayContaining([
        "2026-12-11T00:00:00.000Z",
        "2026-12-12T00:00:00.000Z",
        2,
      ]),
    );
  });
});
