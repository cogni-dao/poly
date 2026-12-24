// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2025 Cogni-DAO

/**
 * Module: `@app/(app)/_components/wallets-table/buildWalletRows`
 * Purpose: Pure row-merge helper for the shared `WalletsTable`.
 *          - `buildWalletRows`: research/full variant → leaderboard rows.
 *          The copy-traded variant left with the copy-trade runtime (task.1791071283).
 * Scope: Pure. No I/O. No React.
 * Invariants: Rows emitted here always satisfy the `WalletRow` shape so the shared columns render uniformly.
 * Side-effects: none
 * @internal
 */

import type { WalletTopTraderItem } from "@cogni/poly-ai-tools";

import type { WalletRow } from "./columns";

/** Research/full variant — the live leaderboard as table rows (copy tracking was removed with the copy-trade runtime). */
export function buildWalletRows(
	traders: ReadonlyArray<WalletTopTraderItem>,
): WalletRow[] {
	return traders.map((t) => ({
		...t,
		tracked: false,
		targetId: undefined,
		statsSource: "leaderboard",
	}));
}
