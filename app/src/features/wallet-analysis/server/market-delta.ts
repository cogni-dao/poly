// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-delta`
 * Purpose: Market-level return delta |Δ| between a Cogni wallet and its copy target
 *   over finished markets, plus how many of the target's markets we followed
 *   (story.5027). One pure function; the goal KPI calculator and quant research
 *   call it on the same Data API v2 CLOSED rows.
 * Scope: Pure math over position rows. No IO.
 * Invariants:
 *   - MARKET_GRAIN: a market is the event (`event_slug`, else condition). Every
 *     token a side held in it, hedges included, counts toward that side's return.
 *   - ONE_RETURN_FORMULA: market return = Σ (realized_pnl + unrealized_pnl) ÷
 *     Σ (avg_price × total_size + entry_fees_usdc), the same for both sides.
 *   - RESOLVED_INCLUDES_UNREDEEMED: callers pass CLOSED rows plus OPEN rows whose
 *     status is REDEEMABLE at price 0 or 1 (`isResolvedRow`). The CLOSED book omits
 *     unredeemed losers, which would inflate a return. `total_cost_usdc` is not used: on
 *     CLOSED rows it carries only the fees of an emptied position.
 *   - FINISHED_IN_WINDOW: a market counts when its latest leg `end_date` is inside
 *     [windowStart, windowEnd). Callers read rows with a lookback before the window,
 *     so a hedge leg that closed earlier still joins its market.
 *   - FINISHED_ONLY: a market counts only when every row of it on both sides has an
 *     `end_date` before the window end.
 *   - WHOLE_TARGET_BOOK: target rows must be the target's complete CLOSED book for
 *     the window, never a cohort of markets we hold, or the comparison is circular.
 *   - FOLLOW_RATE_GUARDS_THE_SHARE: entering fewer, easier markets raises the
 *     within-threshold share without better copying; follow rate exposes it.
 *   - UNKNOWN_IS_UNAVAILABLE: below MIN_COMPARABLE_MARKETS comparable markets, the
 *     share and the median are null, never a number.
 * Side-effects: none
 * Links: https://poly.cognidao.org/work/items/story.5027
 * @public
 */

/** |Δ| at or below this many percentage points counts as a faithful market. */
export const MARKET_DELTA_THRESHOLD_PP = 10;
export const MIN_COMPARABLE_MARKETS = 20;

export interface ClosedPositionRow {
  condition_id: string;
  event_slug?: string | null | undefined;
  end_date?: string | null | undefined;
  avg_price: number;
  total_size: number;
  realized_pnl: number;
  unrealized_pnl?: number | undefined;
  status?: string | undefined;
  current_price?: number | undefined;
  entry_fees_usdc?: number | undefined;
}

export interface MarketDelta {
  market: string;
  ourReturnPct: number;
  targetReturnPct: number;
  /** target − ours, percentage points; positive = target ahead. */
  signedGapPp: number;
  ourCostUsdc: number;
}

export interface MarketDeltaSummary {
  targetMarkets: number;
  ourMarkets: number;
  comparableMarkets: number;
  followRate: number | null;
  withinThresholdShare: number | null;
  medianAbsGapPp: number | null;
  meanAbsGapPp: number | null;
  markets: MarketDelta[];
}

/** CLOSED, or settled at a terminal price but not yet redeemed. */
export function isResolvedRow(row: ClosedPositionRow): boolean {
  return (
    row.status === "CLOSED" ||
    (row.status === "REDEEMABLE" && (row.current_price === 0 || row.current_price === 1))
  );
}

type Book = Map<string, { pnl: number; cost: number; finished: boolean; endMs: number }>;

function book(rows: readonly ClosedPositionRow[], windowEndMs: number): Book {
  const out: Book = new Map();
  for (const row of rows) {
    if (row.status !== undefined && !isResolvedRow(row)) continue;
    const market = row.event_slug || row.condition_id.toLowerCase();
    const endMs = row.end_date ? Date.parse(row.end_date) : Number.NaN;
    const entry = out.get(market) ?? { pnl: 0, cost: 0, finished: true, endMs: 0 };
    entry.pnl += row.realized_pnl + (row.unrealized_pnl ?? 0);
    entry.cost += row.avg_price * row.total_size + (row.entry_fees_usdc ?? 0);
    entry.finished &&= Number.isFinite(endMs) && endMs < windowEndMs;
    entry.endMs = Math.max(entry.endMs, Number.isFinite(endMs) ? endMs : 0);
    out.set(market, entry);
  }
  return out;
}

export function summarizeMarketDelta(input: {
  ours: readonly ClosedPositionRow[];
  target: readonly ClosedPositionRow[];
  windowEnd: Date;
  /** Markets whose latest leg end precedes this are lookback context only. */
  windowStart?: Date;
  minComparable?: number;
  /** |Δ| at or below this many percentage points counts as faithful; defaults to MARKET_DELTA_THRESHOLD_PP. */
  thresholdPp?: number;
}): MarketDeltaSummary {
  const end = input.windowEnd.getTime();
  const start = input.windowStart?.getTime() ?? Number.NEGATIVE_INFINITY;
  const ours = book(input.ours, end);
  const target = book(input.target, end);
  const inWindow = (m: { finished: boolean; cost: number; endMs: number }) =>
    m.finished && m.cost > 0 && m.endMs >= start;
  const finishedTarget = [...target].filter(([, t]) => inWindow(t));
  const finishedOurs = [...ours].filter(([, o]) => inWindow(o));
  const markets: MarketDelta[] = [];
  for (const [market, t] of finishedTarget) {
    const o = ours.get(market);
    if (!o || !o.finished || !(o.cost > 0)) continue;
    const ourReturnPct = (o.pnl / o.cost) * 100;
    const targetReturnPct = (t.pnl / t.cost) * 100;
    markets.push({
      market,
      ourReturnPct: round(ourReturnPct),
      targetReturnPct: round(targetReturnPct),
      signedGapPp: round(targetReturnPct - ourReturnPct),
      ourCostUsdc: round(o.cost),
    });
  }
  const abs = markets.map((m) => Math.abs(m.signedGapPp)).sort((a, b) => a - b);
  const valid = abs.length >= (input.minComparable ?? MIN_COMPARABLE_MARKETS);
  const mid = Math.floor(abs.length / 2);
  return {
    targetMarkets: finishedTarget.length,
    ourMarkets: finishedOurs.length,
    comparableMarkets: markets.length,
    followRate:
      finishedTarget.length > 0 ? round(markets.length / finishedTarget.length, 6) : null,
    withinThresholdShare: valid
      ? round(abs.filter((v) => v <= (input.thresholdPp ?? MARKET_DELTA_THRESHOLD_PP)).length / abs.length, 6)
      : null,
    medianAbsGapPp: valid
      ? round(abs.length % 2 ? (abs[mid] ?? 0) : ((abs[mid - 1] ?? 0) + (abs[mid] ?? 0)) / 2)
      : null,
    meanAbsGapPp: valid ? round(abs.reduce((s, v) => s + v, 0) / abs.length) : null,
    markets,
  };
}

function round(value: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}
