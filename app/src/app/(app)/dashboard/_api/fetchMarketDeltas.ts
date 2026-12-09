// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import {
	type PolyAccountMarketDeltasResponse,
	PolyAccountMarketDeltasResponseSchema,
	type PolyMarketDeltasSort,
	type PolyWalletOverviewInterval,
} from "@cogni/poly-node-contracts";

export const MARKET_DELTAS_PAGE_SIZE = 25;

/**
 * One page of the saved market-delta rows (owner transport of
 * `poly.account.market-deltas.v1`). `limit: 0` reads the aggregate only.
 */
export async function fetchMarketDeltas(args: {
	interval: PolyWalletOverviewInterval;
	sort: PolyMarketDeltasSort;
	limit: number;
	cursor?: string | undefined;
	includeAggregate: boolean;
}): Promise<PolyAccountMarketDeltasResponse> {
	const params = new URLSearchParams({
		interval: args.interval,
		sort: args.sort,
		limit: String(args.limit),
		include_aggregate: String(args.includeAggregate),
	});
	if (args.cursor) params.set("cursor", args.cursor);
	const response = await fetch(
		`/api/v1/poly/wallet/market-deltas?${params.toString()}`,
		{ credentials: "include", cache: "no-store" },
	);
	if (!response.ok) {
		throw new Error(`market deltas failed: ${response.status}`);
	}
	return PolyAccountMarketDeltasResponseSchema.parse(await response.json());
}
