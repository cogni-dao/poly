// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** App-local binding for the algorithm net P&L account read (task.1791071044). */

import type {
	PolyAccountAlgorithmNetPnlQuery,
	PolyAccountAlgorithmNetPnlResponse,
} from "@cogni/poly-node-contracts";

import { getAlgorithmNetPnlForAccount } from "@/features/wallet-analysis/server/algorithm-net-pnl-read";

import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

/**
 * One handler serves the delegated route and the `node-ai` KPI reader. It filters by
 * the account the executor authorized (ACCOUNT_IS_EXPLICIT), never the wire value.
 */
export const algorithmNetPnlAccountReadHandler: AccountReadHandler<
	PolyAccountAlgorithmNetPnlQuery,
	PolyAccountAlgorithmNetPnlResponse
> = (tx, input, accountId) =>
	getAlgorithmNetPnlForAccount(tx, accountId, input);

/** Terminal-event counts for the read. Counts and flags only; no account data. */
export function algorithmNetPnlExtra(context: {
	status: AccountReadStatus;
	data: PolyAccountAlgorithmNetPnlResponse | null;
}): Record<string, unknown> {
	const data = context.data;
	if (context.status !== "ok" || !data) return {};
	return {
		algorithmId: data.algorithm_id,
		...(data.mode ? { mode: data.mode } : {}),
		...(data.by_family ? { familyCount: data.by_family.length } : {}),
		settledMarkets: data.settled.markets,
		settledFills: data.settled.fills,
		unknownFeeFills: data.settled.unknown_fee_fills,
		openMarkets: data.open.markets,
		ordersUnproven: data.orders.unproven,
		netPnlKnown: data.settled.net_pnl_usdc !== null,
	};
}
