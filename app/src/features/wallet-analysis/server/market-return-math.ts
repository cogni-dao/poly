// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/wallet-analysis/server/market-return-math`
 * Purpose: Pure single-wallet formulas for the dashboard Markets aggregation table: the
 *   realized P/L of one leg (`computeRealizedPnl`). No DB, no env, no logging.
 *   It holds no copy-return gap: the gap of a market is a saved market-delta row
 *   (story.5031, design atom `market-delta-contract` section 4 deleted `edgeGap`,
 *   `blendTargetReturns` and `positionReturnPct`).
 * Scope: Pure functions. Imported by `market-exposure-service.ts` and the account economics.
 * Invariants:
 *   - NULL_WHEN_UNDEFINED: divide-by-zero on `totalBuyNotional` returns
 *     `null`, never `Infinity` / `NaN`. UI must render `—`.
 *   - OUTCOME_AUTHORITATIVE_REMAINING_VALUE: when `marketOutcome` is
 *     `winner` or `loser`, `computeRealizedPnl` derives the remaining-
 *     shares value from outcome (`netShares × payout` for winners, `0` for
 *     losers) and ignores `currentMarkValue`. `payout` is the caller's
 *     effective payout (`effectivePayout`: the recorded payout, else winner
 *     1 / loser 0), so a 50-50 split pays 0.5 a share, never $1. A winner
 *     whose payout is null (a conflicted row the economic model refuses to
 *     guess) is valued from the mark like `unknown`, never at $1. This sidesteps Polymarket's
 *     stale-echo race — Data API rows continue to mid-price after CTF
 *     burn — and yields the deterministic payout that recovers a
 *     redeemed winner's P/L. `currentMarkValue` is only consulted for
 *     unresolved markets (`outcome` null or `"unknown"`).
 *   - NO_GAP_FROM_WINNER_FLAGS: no copy gap, KPI or Closed-list value reads these
 *     winner flags; resolution comes from Gamma settle prices.
 * Side-effects: none
 * @internal
 */

export type MarketOutcome = "winner" | "loser" | "unknown" | null;

export type RealizedPnlInput = {
  totalBuyNotional: number;
  realizedCash: number;
  currentMarkValue: number;
  /** Σ BUY shares − Σ SELL shares from poly_trader_fills. */
  netShares: number;
  marketOutcome: MarketOutcome;
  /**
   * The leg's effective payout per share (`effectivePayout`), already
   * resolved by the caller: the recorded payout, else winner 1 / loser 0,
   * else null. This function never re-derives it.
   */
  payout: number | null;
};

export type RealizedPnl = {
  pnlUsd: number;
  pnlPct: number | null;
  redemptionProceeds: number;
};

const PCT_DECIMALS = 4;
const USD_DECIMALS = 2;

/**
 * Realized P/L for one (wallet, condition, token) leg in USD.
 *
 * For resolved markets the outcome — not the current mark — dictates the
 * remaining-shares value:
 *
 *   - `winner`: pnlUsd = realizedCash + (max(0, netShares) × payout) − totalBuyNotional (payout 1 unless a split)
 *   - `loser`:  pnlUsd = realizedCash − totalBuyNotional
 *   - `unknown` / null (or a winner with no payout): pnlUsd = realizedCash + currentMarkValue − totalBuyNotional  (MTM)
 *
 * Using the deterministic outcome instead of `currentMarkValue` for
 * resolved markets sidesteps two real-world races: (a) Polymarket
 * continues to echo a row with stale `current_value_usdc` for several
 * minutes after CTF burn, which would otherwise leak the payout into
 * "still on chain" and zero out the redemption credit; (b) winners that
 * mark at ~$0.95 mid-resolution would under-count their realized payout.
 *
 * `pnlPct` is `pnlUsd / totalBuyNotional`, `null` when no capital was
 * deployed. Renders as `—` upstream.
 */
export function computeRealizedPnl(input: RealizedPnlInput): RealizedPnl {
  const {
    totalBuyNotional,
    realizedCash,
    currentMarkValue,
    netShares,
    marketOutcome,
    payout,
  } = input;
  const remainingValue = remainingSharesValue({
    netShares,
    currentMarkValue,
    marketOutcome,
    payout,
  });
  const pnlUsdRaw = realizedCash + remainingValue - totalBuyNotional;
  const pnlUsd = Number.isFinite(pnlUsdRaw) ? roundUsd(pnlUsdRaw) : 0;
  const pnlPct =
    Number.isFinite(totalBuyNotional) && totalBuyNotional > 0
      ? roundPct(pnlUsdRaw / totalBuyNotional)
      : null;
  const redemptionProceeds =
    marketOutcome === "winner" &&
    payout !== null &&
    Number.isFinite(payout) &&
    Number.isFinite(netShares) &&
    netShares > 0
      ? roundUsd(netShares * payout)
      : 0;
  return {
    pnlUsd,
    pnlPct,
    redemptionProceeds,
  };
}

function remainingSharesValue(input: {
  netShares: number;
  currentMarkValue: number;
  marketOutcome: MarketOutcome;
  payout: number | null;
}): number {
  if (input.marketOutcome === "winner" && input.payout !== null) {
    return Number.isFinite(input.netShares) &&
      input.netShares > 0 &&
      Number.isFinite(input.payout)
      ? input.netShares * input.payout
      : 0;
  }
  if (input.marketOutcome === "loser") return 0;
  return Number.isFinite(input.currentMarkValue) ? input.currentMarkValue : 0;
}

function roundPct(value: number): number {
  const m = 10 ** PCT_DECIMALS;
  return Math.round(value * m) / m;
}

function roundUsd(value: number): number {
  const m = 10 ** USD_DECIMALS;
  return Math.round(value * m) / m;
}
