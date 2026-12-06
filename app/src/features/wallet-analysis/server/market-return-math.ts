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
 *     shares value from outcome (`netShares × $1` for winners, `0` for
 *     losers) and ignores `currentMarkValue`. This sidesteps Polymarket's
 *     stale-echo race — Data API rows continue to mid-price after CTF
 *     burn — and yields the deterministic payout that recovers a
 *     redeemed winner's P/L. `currentMarkValue` is only consulted for
 *     unresolved markets (`outcome` null or `"unknown"`).
 *   - NO_GAP_FROM_WINNER_FLAGS: no copy gap, KPI or Closed-list value reads these
 *     winner flags; resolution comes from Gamma settle prices (bug.5088 is outside it).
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
 *   - `winner`: pnlUsd = realizedCash + (max(0, netShares) × $1) − totalBuyNotional
 *   - `loser`:  pnlUsd = realizedCash − totalBuyNotional
 *   - `unknown` / null: pnlUsd = realizedCash + currentMarkValue − totalBuyNotional  (MTM)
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
  } = input;
  const remainingValue = remainingSharesValue({
    netShares,
    currentMarkValue,
    marketOutcome,
  });
  const pnlUsdRaw = realizedCash + remainingValue - totalBuyNotional;
  const pnlUsd = Number.isFinite(pnlUsdRaw) ? roundUsd(pnlUsdRaw) : 0;
  const pnlPct =
    Number.isFinite(totalBuyNotional) && totalBuyNotional > 0
      ? roundPct(pnlUsdRaw / totalBuyNotional)
      : null;
  const redemptionProceeds =
    marketOutcome === "winner" && Number.isFinite(netShares) && netShares > 0
      ? roundUsd(netShares) // $1/share payout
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
}): number {
  if (input.marketOutcome === "winner") {
    return Number.isFinite(input.netShares) && input.netShares > 0
      ? input.netShares // 1 USDC/share for winning binary token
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
