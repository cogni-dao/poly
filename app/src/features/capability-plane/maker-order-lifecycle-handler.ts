// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** App-local binding for `poly.account.maker-order-lifecycle.v1` (task.1791071199). */

import type {
	PolyAccountMakerOrderLifecycleQuery,
	PolyAccountMakerOrderLifecycleResponse,
} from "@cogni/poly-node-contracts";
import {
	getMakerOrderLifecycleForAccount,
	InvalidMakerOrderLifecycleCursorError,
} from "@/features/wallet-analysis/server/maker-order-lifecycle-read";
import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

/** Filters by the account the executor authorized (ACCOUNT_IS_EXPLICIT), never the wire value. */
export const makerOrderLifecycleAccountReadHandler: AccountReadHandler<
	PolyAccountMakerOrderLifecycleQuery,
	PolyAccountMakerOrderLifecycleResponse
> = (tx, input, accountId) =>
	getMakerOrderLifecycleForAccount(tx, accountId, input);

/** An undecodable cursor is a caller problem: the executor renders it as 400 `invalid_query`. */
export function classifyMakerOrderLifecycleError(
	error: unknown,
): "invalid_input" | undefined {
	return error instanceof InvalidMakerOrderLifecycleCursorError
		? "invalid_input"
		: undefined;
}

/** Terminal-event counts and flags only; no account data. */
export function makerOrderLifecycleExtra(context: {
	status: AccountReadStatus;
	data: PolyAccountMakerOrderLifecycleResponse | null;
}): Record<string, unknown> {
	const data = context.data;
	if (context.status !== "ok" || !data) return {};
	return {
		ordersCount: data.orders.length,
		complete: data.complete,
		unplacedRowCount: data.unplaced_row_count,
		hasNextPage: data.next_cursor !== null,
	};
}
