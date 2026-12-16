// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@app/(app)/_components/markets-table`
 * Purpose: Public surface for the markets-aggregation table (Live view) and the saved-rows Closed view.
 * Scope: Re-exports only.
 * Side-effects: none
 * @public
 */

export type { ClosedMarketsProps } from "./ClosedMarkets";
export { ClosedMarkets } from "./ClosedMarkets";
export type { DeltaDistributionProps } from "./DeltaDistribution";
export { DeltaDistribution } from "./DeltaDistribution";
export type { MarketsTableProps, StatusFilter } from "./MarketsTable";
export { MarketsTable } from "./MarketsTable";
export type {
	MarketSlateRowMeta,
	MarketSlateRowStage,
	MarketsTableRowGroup,
	MergeMarketsWithSlateOptions,
	OurMarketsStageFilter,
	OurPositionSummary,
} from "./mergeSlate";
export {
	computeGroupLockedPairEdge,
	computeLineLockedPairEdge,
	enrichClosedMarketGroups,
	formatSharesCell,
	formatStartsLabel,
	formatVwapCents,
	groupFillsAndOpen,
	mergeMarketsWithSlate,
	summarizeGroupVwap,
	summarizeOurPosition,
} from "./mergeSlate";
