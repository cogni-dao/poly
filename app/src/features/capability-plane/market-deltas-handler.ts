// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/** App-local binding for the saved market-delta account-read capability (story.5031 S3). */

import type {
	PolyAccountMarketDeltasQuery,
	PolyAccountMarketDeltasResponse,
} from "@cogni/poly-node-contracts";

import {
	getMarketDeltasForAccount,
	InvalidMarketDeltaCursorError,
} from "@/features/wallet-analysis/server/market-deltas-read";

import type {
	AccountReadHandler,
	AccountReadStatus,
} from "./execute-account-read";

type MarketDeltasInput = Omit<
	PolyAccountMarketDeltasQuery,
	"billing_account_id"
> & { billing_account_id?: string };

/** One handler serves the owner and delegate transports with identical saved rows. */
export const marketDeltasAccountReadHandler: AccountReadHandler<
	MarketDeltasInput,
	PolyAccountMarketDeltasResponse
> = (tx, input, accountId) => getMarketDeltasForAccount(tx, accountId, input);

export function classifyMarketDeltasError(
	error: unknown,
): "invalid_input" | undefined {
	return error instanceof InvalidMarketDeltaCursorError
		? "invalid_input"
		: undefined;
}

export function marketDeltasExtra(context: {
	status: AccountReadStatus;
	data: PolyAccountMarketDeltasResponse | null;
}): Record<string, unknown> {
	return {
		marketsCount: context.data?.markets.length ?? 0,
		...(context.status === "ok" && context.data
			? {
					freshness: context.data.freshness.status,
					...(context.data.aggregate
						? {
								eligibleMarkets: context.data.aggregate.eligible_markets,
								comparableMarkets: context.data.aggregate.comparable_markets,
							}
						: {}),
				}
			: {}),
	};
}
