// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/dashboard/_components/MarketDeltaHistogram`
 * Purpose: The one |Δ| histogram of the dashboard, shown above the Positions and Markets tabs so it
 *   is visible in every view and filter. It renders the SQL aggregate of the saved market-delta
 *   rows (`poly.account.market-deltas.v1`) for the selected interval, with the freshness and
 *   closed-history coverage notice of `DeltaDistribution`.
 * Scope: Client component. It computes no bin, median or share; it shares its query with the
 *   Closed markets list (`useMarketDeltasAggregate`), so there is no second fetch path.
 * Side-effects: IO (React Query)
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, work/items/task.1791071021
 * @public
 */

"use client";

import type { PolyWalletOverviewInterval } from "@cogni/poly-node-contracts";
import type { ReactElement } from "react";

import {
	closedHistoryNote,
	DeltaDistribution,
} from "@/app/(app)/_components/markets-table/DeltaDistribution";
import { useMarketDeltasAggregate } from "../_hooks/useMarketDeltas";

export function MarketDeltaHistogram({
	interval,
}: {
	interval: PolyWalletOverviewInterval;
}): ReactElement {
	const aggregate = useMarketDeltasAggregate(interval);
	return (
		<div
			aria-busy={aggregate.isPlaceholderData}
			className={
				aggregate.isPlaceholderData
					? "opacity-50 transition-opacity"
					: "transition-opacity"
			}
		>
			<DeltaDistribution
				aggregate={aggregate.data?.aggregate}
				freshness={aggregate.data?.freshness}
				closedHistoryNote={
					aggregate.data
						? closedHistoryNote(
								aggregate.data.window,
								aggregate.data.closed_coverage_days,
							)
						: null
				}
				subtitle={`finished markets · ${interval}`}
			/>
		</div>
	);
}
