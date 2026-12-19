// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** App-local binding for `poly.account.own-trades.v1` (task.1791071157). */

import type {
	PolyAccountOwnTradesQuery,
	PolyAccountOwnTradesResponse,
} from "@cogni/poly-node-contracts";
import {
	getOwnTradesForAccount,
	InvalidOwnTradesCursorError,
} from "@/features/wallet-analysis/server/own-trades-read";
import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

/** Filters by the account the executor authorized (ACCOUNT_IS_EXPLICIT), never the wire value. */
export const ownTradesAccountReadHandler: AccountReadHandler<
	PolyAccountOwnTradesQuery,
	PolyAccountOwnTradesResponse
> = (tx, input, accountId) => getOwnTradesForAccount(tx, accountId, input);

/** An undecodable cursor is a caller problem: the executor renders it as 400 `invalid_query`. */
export function classifyOwnTradesError(
	error: unknown,
): "invalid_input" | undefined {
	return error instanceof InvalidOwnTradesCursorError
		? "invalid_input"
		: undefined;
}

/** Terminal-event counts and flags only; no account data. */
export function ownTradesExtra(context: {
	status: AccountReadStatus;
	data: PolyAccountOwnTradesResponse | null;
}): Record<string, unknown> {
	const data = context.data;
	if (context.status !== "ok" || !data) return {};
	return {
		tradesCount: data.trades.length,
		complete: data.complete,
		unrecordedOrderCount: data.unrecorded_order_count,
		hasNextPage: data.next_cursor !== null,
	};
}
