// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/analysis/market-resolution`
 * Purpose: The one definition of "this CLOB market has a single winner", shared by the outcome writer and the mark-price reader.
 * Scope: Pure. Reads the `tokens[].winner` facts of a CLOB `/markets/{conditionId}` response. Does not fetch, write, or price anything.
 * Invariants:
 *   - UNIQUE_WINNER_ONLY: a token is a winner fact only when it is the single token with `winner === true`. A 50-50 (void) market closes with every token `winner:false`, and a malformed response can carry several winners; neither names a winner, and neither makes the others losers.
 * Side-effects: none
 * Links: work/items/bug.5086
 * @public
 */

import type { MarketResolutionInput } from "./wallet-metrics.js";

/**
 * Token id of the market's only winner, or `null` when there is not exactly
 * one (open, 50-50 void, closed-but-unresolved, or contradictory evidence).
 * Does not look at `closed`; callers decide what an open market means.
 */
export function uniqueWinnerTokenId(
  resolution: Pick<MarketResolutionInput, "tokens">
): string | null {
  let winner: string | null = null;
  for (const token of resolution.tokens) {
    if (token.winner !== true) continue;
    if (winner !== null) return null;
    winner = token.token_id;
  }
  return winner;
}

/**
 * Payout per share of one resolved token row: the recorded payout when
 * present, else winner 1 / loser 0, else `null` (open or unknown). The same
 * rule as the SQL fragment `effectivePayoutSql` and the net-P&L calculator's
 * `COALESCE(o.payout, CASE outcome WHEN 'winner' THEN 1 WHEN 'loser' THEN 0 END)`:
 * a 50-50 split recorded at 0.5 pays 0.5, never 1. Drizzle returns `numeric`
 * as a string, so null, undefined and `""` are absent before `Number()`
 * (`Number("") === 0` would value a winner at zero); a non-finite parse also
 * falls back to the outcome rule.
 */
export function effectivePayout(
  outcome: string | null | undefined,
  payout: string | number | null | undefined
): number | null {
  if (payout !== null && payout !== undefined && payout !== "") {
    const parsed = Number(payout);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (outcome === "winner") return 1;
  if (outcome === "loser") return 0;
  return null;
}
