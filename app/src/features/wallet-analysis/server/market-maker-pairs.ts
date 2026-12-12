// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-maker-pairs`
 * Purpose: Pure pair accounting for the two-sided market maker
 *   (`poly.market-maker.two-sided`, task.1791071065). Turns per-leg aggregates
 *   (or ledger-shaped fills) into per-condition pairs, pair cost, unmatched
 *   shares and cost, fees, and a summary with the median pair cost.
 * Scope: Pure functions. No IO, no clock, no DB. The SQL read in
 *   `market-maker-pairs-read.ts` aggregates per (market, token) and calls
 *   `pairAccounting`; tests call `pairAccountingFromFills`.
 * Invariants:
 *   - ORACLE_PARITY: the math is the reference oracle's
 *     (`app/scripts/market-maker-pairs.mjs`, PR #451) line for line:
 *       vwap            = Σ price × shares / Σ shares, null at 0 shares
 *       heavy, light    = legs by shares, descending; a missing leg is 0 shares
 *       pairs           = min(heavy.shares, light.shares)
 *       pair_cost       = heavy.vwap + light.vwap, null unless both exist
 *       pair_edge_cents = (1 − pair_cost) × 100
 *       unmatched       = heavy.shares − light.shares, costed at heavy.vwap
 *       total_cost      = heavy.cost + light.cost (fees excluded)
 *       median          = sorted pair costs [floor(n / 2)] (upper median)
 *     Definitions are owned by hub atom market-maker-pricing-engine §Calibration.
 *   - FEES_UNKNOWN_IS_NULL: a fill whose ledger `fees_usdc` is NULL makes its
 *     leg's, its condition's and the summary's `fees_usdc` null and counts in
 *     `fills_missing_fees`. Unknown is never 0 (NO_FABRICATED_VALUES). Live
 *     CLOB responses carry no fee, so live legs read null; "0 fees" is proven
 *     from CLOB trades, not here.
 *   - ORDER_TIMES: `first_order`/`last_order` are ledger `observed_at` values,
 *     which for maker rows are quote placement times, not trade times.
 *   - DETERMINISTIC: legs and conditions get a total order (token id and
 *     condition id break ties), so one input yields one output.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine,
 *   https://poly.cognidao.org/work/items/task.1791071065
 * @public
 */

import type {
  PolyMarketMakerConditionPairs,
  PolyMarketMakerLeg,
  PolyMarketMakerPairsSummary,
} from "@cogni/poly-node-contracts";

/**
 * One ledger row with realized fill facts. `condition_id` is the bare,
 * lower-case grouping key the SQL read uses. `fees` is null when the venue did
 * not report it.
 */
export type MarketMakerLedgerFill = {
  readonly condition_id: string;
  readonly market_id: string;
  readonly token_id: string;
  readonly outcome: string | null;
  readonly price: number;
  readonly shares: number;
  readonly fees: number | null;
  readonly observed_at: string;
};

/** One outcome token's fills on one condition, summed. The SQL read returns these. */
export type MarketMakerLegAggregate = {
  readonly condition_id: string;
  readonly market_id: string;
  readonly token_id: string;
  readonly outcome: string | null;
  readonly fills: number;
  readonly shares: number;
  /** Σ price × shares. */
  readonly cost: number;
  /** Σ fees; null when any fill of the leg has no recorded fee. */
  readonly fees_usdc: number | null;
  readonly fills_missing_fees: number;
  readonly first_order: string;
  readonly last_order: string;
};

export type MarketMakerPairAccounting = {
  readonly summary: PolyMarketMakerPairsSummary;
  readonly conditions: PolyMarketMakerConditionPairs[];
};

const EMPTY_LEG: PolyMarketMakerLeg = {
  token_id: "",
  outcome: null,
  fills: 0,
  shares: 0,
  cost: 0,
  vwap: null,
  fees_usdc: 0,
  fills_missing_fees: 0,
};

/** Sum two fee amounts; unknown (null) on either side stays unknown. */
function addKnown(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

/** The JS twin of the SQL `GROUP BY condition, token`: one aggregate per leg. */
export function legsFromFills(
  fills: readonly MarketMakerLedgerFill[],
): MarketMakerLegAggregate[] {
  const legs = new Map<string, MarketMakerLegAggregate>();
  for (const fill of fills) {
    const key = `${fill.condition_id}\u0000${fill.token_id}`;
    const prior = legs.get(key);
    legs.set(key, {
      condition_id: fill.condition_id,
      market_id: prior?.market_id ?? fill.market_id,
      token_id: fill.token_id,
      outcome: prior?.outcome ?? fill.outcome,
      fills: (prior?.fills ?? 0) + 1,
      shares: (prior?.shares ?? 0) + fill.shares,
      cost: (prior?.cost ?? 0) + fill.price * fill.shares,
      fees_usdc: addKnown(prior === undefined ? 0 : prior.fees_usdc, fill.fees),
      fills_missing_fees:
        (prior?.fills_missing_fees ?? 0) + (fill.fees === null ? 1 : 0),
      first_order:
        prior && prior.first_order < fill.observed_at
          ? prior.first_order
          : fill.observed_at,
      last_order:
        prior && prior.last_order > fill.observed_at
          ? prior.last_order
          : fill.observed_at,
    });
  }
  return [...legs.values()];
}

function toLeg(aggregate: MarketMakerLegAggregate): PolyMarketMakerLeg {
  return {
    token_id: aggregate.token_id,
    outcome: aggregate.outcome,
    fills: aggregate.fills,
    shares: aggregate.shares,
    cost: aggregate.cost,
    vwap: aggregate.shares > 0 ? aggregate.cost / aggregate.shares : null,
    fees_usdc: aggregate.fees_usdc,
    fills_missing_fees: aggregate.fills_missing_fees,
  };
}

/** Pair accounting per condition plus a summary, from per-leg aggregates. */
export function pairAccounting(
  legAggregates: readonly MarketMakerLegAggregate[],
): MarketMakerPairAccounting {
  const byCondition = new Map<string, MarketMakerLegAggregate[]>();
  for (const leg of legAggregates) {
    const legs = byCondition.get(leg.condition_id) ?? [];
    legs.push(leg);
    byCondition.set(leg.condition_id, legs);
  }

  const conditions: PolyMarketMakerConditionPairs[] = [];
  for (const [conditionId, aggregates] of byCondition) {
    const legs = aggregates
      .map(toLeg)
      .sort((a, b) =>
        b.shares !== a.shares
          ? b.shares - a.shares
          : a.token_id < b.token_id
            ? -1
            : a.token_id > b.token_id
              ? 1
              : 0,
      );
    const heavy = legs[0] ?? EMPTY_LEG;
    const light = legs[1] ?? EMPTY_LEG;
    const pairs = Math.min(heavy.shares, light.shares);
    const pairCost =
      heavy.vwap !== null && light.vwap !== null
        ? heavy.vwap + light.vwap
        : null;
    const unmatchedShares = heavy.shares - light.shares;
    const unmatchedCost =
      heavy.vwap !== null ? unmatchedShares * heavy.vwap : 0;
    const totalCost = heavy.cost + light.cost;
    conditions.push({
      condition_id: conditionId,
      market_id: aggregates[0]?.market_id ?? conditionId,
      first_order: aggregates.reduce(
        (min, leg) => (leg.first_order < min ? leg.first_order : min),
        aggregates[0]?.first_order ?? "",
      ),
      last_order: aggregates.reduce(
        (max, leg) => (leg.last_order > max ? leg.last_order : max),
        aggregates[0]?.last_order ?? "",
      ),
      legs,
      pairs,
      pair_cost: pairCost,
      pair_edge_cents: pairCost === null ? null : (1 - pairCost) * 100,
      unmatched_shares: unmatchedShares,
      unmatched_cost: unmatchedCost,
      unmatched_share_of_cost: totalCost > 0 ? unmatchedCost / totalCost : null,
      fees_usdc: addKnown(heavy.fees_usdc, light.fees_usdc),
      fills_missing_fees: heavy.fills_missing_fees + light.fills_missing_fees,
      total_cost: totalCost,
    });
  }
  // Newest first by first order, as the oracle sorts by first fill; condition id breaks ties.
  conditions.sort((a, b) =>
    a.first_order !== b.first_order
      ? a.first_order < b.first_order
        ? 1
        : -1
      : a.condition_id < b.condition_id
        ? -1
        : a.condition_id > b.condition_id
          ? 1
          : 0,
  );

  const paired = conditions
    .map((row) => row.pair_cost)
    .filter((cost): cost is number => cost !== null)
    .sort((a, b) => a - b);
  const totalCost = conditions.reduce((sum, row) => sum + row.total_cost, 0);
  const unmatchedCost = conditions.reduce(
    (sum, row) => sum + row.unmatched_cost,
    0,
  );
  return {
    conditions,
    summary: {
      conditions: conditions.length,
      conditions_with_both_legs: paired.length,
      fills: conditions.reduce(
        (sum, row) => sum + row.legs.reduce((n, leg) => n + leg.fills, 0),
        0,
      ),
      pairs: conditions.reduce((sum, row) => sum + row.pairs, 0),
      median_pair_cost:
        paired.length > 0 ? (paired[Math.floor(paired.length / 2)] ?? null) : null,
      total_cost: totalCost,
      unmatched_cost: unmatchedCost,
      unmatched_share_of_cost: totalCost > 0 ? unmatchedCost / totalCost : null,
      fees_usdc: conditions.reduce<number | null>(
        (sum, row) => addKnown(sum, row.fees_usdc),
        0,
      ),
      fills_missing_fees: conditions.reduce(
        (sum, row) => sum + row.fills_missing_fees,
        0,
      ),
    },
  };
}

/** Pair accounting straight from ledger-shaped fills (tests, oracle parity). */
export function pairAccountingFromFills(
  fills: readonly MarketMakerLedgerFill[],
): MarketMakerPairAccounting {
  return pairAccounting(legsFromFills(fills));
}
