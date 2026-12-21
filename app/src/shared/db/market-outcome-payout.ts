// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@/shared/db/market-outcome-payout`
 * Purpose: The SQL form of the effective payout of one `poly_market_outcomes` row: the recorded payout, else winner 1 / loser 0, else NULL.
 * Scope: One pure SQL fragment builder. Does not query, write or round.
 * Invariants:
 *   - ONE_RULE: the same rule as `effectivePayout` (`@cogni/poly-market-provider/analysis`) and the net-P&L calculator's inline `COALESCE(o.payout, CASE o.outcome WHEN 'winner' THEN 1 WHEN 'loser' THEN 0 END)` (`algorithm-net-pnl-read.ts`). A 50-50 split recorded at 0.5 pays 0.5 a share; a NULL-payout winner pays 1. The component parity test pins the three together.
 *   - ALIAS_IS_TRUSTED: `alias` names a table alias written in source, never user input.
 * Side-effects: none
 * Links: work/items/bug.5088
 * @public
 */

import { type SQL, sql } from "drizzle-orm";

/** `COALESCE(<alias>.payout, CASE <alias>.outcome WHEN 'winner' THEN 1 WHEN 'loser' THEN 0 END)`. */
export function effectivePayoutSql(alias: string): SQL {
	const ref = sql.raw(alias);
	return sql`COALESCE(${ref}.payout, CASE ${ref}.outcome WHEN 'winner' THEN 1 WHEN 'loser' THEN 0 END)`;
}
