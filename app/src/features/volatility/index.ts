// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

export { AnimatedNumber } from "./components/AnimatedNumber";
export {
	formatCents,
	formatCompactUsd,
	formatMarketType,
	formatPct,
	formatShortMarketType,
	shortOutcomeLabel,
} from "./components/format";
export {
	type CanvasMultiSeries,
	type CanvasProbabilityPoint,
	type LiveProbabilityAlgoLine,
	type LiveProbabilityAlgoMarker,
	type LiveProbabilityAlgoOverlay,
	type LiveProbabilityAlgoTone,
	type LiveProbabilityAlgoZone,
	LiveProbabilityCanvas,
	type LiveProbabilityPositionDirection,
	type LiveProbabilityPositionStep,
} from "./components/LiveProbabilityCanvas";
export {
	MarketDataGrid,
	type MarketDataGridProps,
} from "./components/MarketDataGrid";
export {
	MarketStreamShell,
	type MarketStreamShellProps,
} from "./components/MarketStreamShell";
export { VolatilityRadarView } from "./components/VolatilityRadarView";
export {
	type ClobMarketIdentity,
	useClobMarketIdentities,
	useClobMarketIdentity,
} from "./hooks/useClobMarketIdentity";
export {
	type ChartTimeframe,
	fetchMarketPriceHistory,
	type HistoryPricePoint,
	type MultiHistoryTarget,
	useMarketPriceHistory,
	useMultiMarketPriceHistory,
} from "./hooks/useMarketPriceHistory";
export {
	type LiveFeedMarketTarget,
	type LiveMarketQuote,
	type LivePriceTick,
	type LiveTradePrint,
	type PolymarketWsStatus,
	usePolymarketLiveFeed,
} from "./hooks/usePolymarketLiveFeed";
export {
	createVolatilityScannerService,
	type VolatilityCandidatePort,
	type VolatilityScannerDeps,
	type VolatilityScannerService,
	type VolatilitySnapshotOutcome,
} from "./server/volatility-scanner-service";
export { mergeSeriesPoints } from "./utils/mergeSeriesPoints";
