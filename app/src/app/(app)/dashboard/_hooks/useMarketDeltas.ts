// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

"use client";

import type {
	PolyMarketDeltasSort,
	PolyWalletOverviewInterval,
} from "@cogni/poly-node-contracts";
import {
	keepPreviousData,
	useInfiniteQuery,
	useQuery,
} from "@tanstack/react-query";
import { DASHBOARD_CACHE_MAX_AGE_MS } from "../_lib/dashboard-cache-store";
import {
	fetchMarketDeltas,
	MARKET_DELTAS_PAGE_SIZE,
} from "../_api/fetchMarketDeltas";

export const MARKET_DELTAS_QUERY_KEY = "dashboard-market-deltas";

/**
 * The Closed view reads saved market-delta rows only (story.5031): the aggregate over EVERY
 * row of the interval from one `limit=0` request, and the rows as a keyset-paged list. The
 * 30-position closed preview of the dashboard snapshot decides nothing here.
 */
export function useMarketDeltasAggregate(interval: PolyWalletOverviewInterval) {
	return useQuery({
		queryKey: [MARKET_DELTAS_QUERY_KEY, "aggregate", interval],
		queryFn: () =>
			fetchMarketDeltas({
				interval,
				sort: "abs_gap",
				limit: 0,
				includeAggregate: true,
			}),
		// An interval switch keeps the previous histogram on screen.
		placeholderData: keepPreviousData,
		staleTime: 60_000,
		gcTime: DASHBOARD_CACHE_MAX_AGE_MS,
		retry: 1,
	});
}

export function useMarketDeltas(
	interval: PolyWalletOverviewInterval,
	sort: PolyMarketDeltasSort,
) {
	// The same query the page-level histogram uses: one fetch for both.
	const aggregate = useMarketDeltasAggregate(interval);
	const rows = useInfiniteQuery({
		queryKey: [MARKET_DELTAS_QUERY_KEY, "rows", interval, sort],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			fetchMarketDeltas({
				interval,
				sort,
				limit: MARKET_DELTAS_PAGE_SIZE,
				cursor: pageParam,
				includeAggregate: false,
			}),
		getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
		placeholderData: keepPreviousData,
		staleTime: 60_000,
		gcTime: DASHBOARD_CACHE_MAX_AGE_MS,
		retry: 1,
	});
	return { aggregate, rows };
}
