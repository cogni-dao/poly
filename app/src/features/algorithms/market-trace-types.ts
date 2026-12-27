// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-trace-types`
 * Purpose: Client-safe pure types for deterministic algorithm market-trace
 *   projections (`algo-market-trace/v1`).
 * Scope: Type definitions and pure constants only. ZERO `node:*` imports, ZERO
 *   I/O, ZERO clock/randomness, so both server handlers and `"use client"`
 *   components import this module directly without pulling `node:crypto`.
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/task.1791071342
 * @public
 */

export type AlgorithmTraceReasonClass =
	| "acting"
	| "expected_hold"
	| "failure"
	| "unclassified";

export type AlgorithmExitMechanism =
	| "paired_opposite_buy_to_settlement"
	| "literal_sell"
	| "hold_to_settlement"
	| "none";

export type AlgorithmTraceHedgeCapBasis =
	| "whole_token_vwap"
	| "whole_token_vwap_upper_bound"
	| "realized_leg_cap"
	| "fifo_unmatched_lots"
	| "unavailable";

export interface AlgorithmTraceFill {
	readonly id: string;
	readonly tsMs: number;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly price: number;
	readonly shares: number;
	readonly role: "maker" | "taker";
	readonly orderId: string;
	readonly feeUsdc: number | null;
}

export interface AlgorithmTraceOrder {
	readonly orderId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly limitPrice: number;
	readonly shares: number | null;
	readonly placedAtMs: number | null;
	readonly status: string;
}

export interface AlgorithmTraceQuote {
	readonly tokenId: string;
	readonly outcome: string | null;
	readonly side: "BUY" | "SELL";
	readonly limitPrice: number;
	readonly shares: number | null;
	readonly level?: number | null;
}

export interface AlgorithmTraceHoldingLot {
	readonly shares: number;
	readonly costUsdc: number;
}

export interface AlgorithmTraceHolding {
	readonly tokenId: string;
	readonly outcome: string | null;
	readonly shares: number;
	readonly costUsdc: number;
	readonly vwap: number | null;
	readonly lots?: readonly AlgorithmTraceHoldingLot[];
}

export interface AlgorithmTracePricePoint {
	readonly tsMs: number;
	readonly mid: number;
}

export interface AlgorithmTraceDecision {
	readonly decidedAtMs: number | null;
	readonly status: string | null;
	readonly outcome: string | null;
	readonly reason: string | null;
	readonly detail: string | null;
}

export type AlgorithmTraceFillSource =
	| "order_trades"
	| "ledger_fallback"
	| "mixed"
	| "none";

export interface AlgorithmMarketTraceInput {
	readonly algorithmId: string;
	readonly algorithmVersionId: string | null;
	readonly configHash: string | null;
	readonly effectiveConfig: Record<string, unknown> | null;
	readonly asOfMs: number;
	readonly conditionId: string;
	readonly marketTitle: string;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly priceSeries: readonly AlgorithmTracePricePoint[];
	readonly fills: readonly AlgorithmTraceFill[];
	readonly restingOrders: readonly AlgorithmTraceOrder[];
	readonly desiredQuotes: readonly AlgorithmTraceQuote[];
	readonly holdings: readonly AlgorithmTraceHolding[];
	readonly latestDecision: AlgorithmTraceDecision | null;
	readonly fillSource?: AlgorithmTraceFillSource;
	readonly fillsTruncated?: boolean;
	readonly tradesTruncated?: boolean;
	readonly restingOrdersTruncated?: boolean;
}

export type AlgorithmTraceMarkerKind =
	| "long_entry"
	| "long_exit"
	| "opposite_leg_buy"
	| "opposite_leg_sell";

export interface AlgorithmTraceMarker {
	readonly id: string;
	readonly tsMs: number;
	readonly tokenId: string;
	readonly outcomeLabel: string;
	readonly side: "BUY" | "SELL";
	readonly role: "maker" | "taker";
	readonly nativePrice: number;
	readonly chartProbA: number;
	readonly secondaryProbB: number | null;
	readonly shares: number;
	readonly kind: AlgorithmTraceMarkerKind;
	readonly label: string;
}

export type AlgorithmTraceLineKind =
	| "vwap_a"
	| "vwap_b_equiv"
	| "resting_order"
	| "desired_quote"
	| "desired_hedge_target"
	| "desired_sell"
	| "settlement_target"
	| "quoting_band_min"
	| "quoting_band_max";

export type AlgorithmTraceTone = "emerald" | "sky" | "amber" | "rose" | "slate";

export interface AlgorithmTraceLine {
	readonly id: string;
	readonly kind: AlgorithmTraceLineKind;
	readonly side: "BUY" | "SELL" | null;
	readonly tokenId: string | null;
	readonly nativePrice: number;
	readonly chartProbA: number;
	readonly shares: number | null;
	readonly label: string;
	readonly sublabel: string | null;
	readonly tone: AlgorithmTraceTone;
	readonly style: "solid" | "dashed" | "dotted";
	readonly extendsFuture: boolean;
}

export type AlgorithmTraceZoneKind =
	| "locked_pair_profit"
	| "underwater_pair_spread"
	| "hedge_profit_target"
	| "adverse_risk"
	| "extreme_odds_no_quote"
	| "settlement_profit";

export interface AlgorithmTraceZone {
	readonly id: string;
	readonly kind: AlgorithmTraceZoneKind;
	readonly minProbA: number;
	readonly maxProbA: number;
	readonly scope: "full" | "future";
	readonly tone: "emerald" | "rose" | "slate";
	readonly label: string | null;
}

export interface AlgorithmMarketTraceSummary {
	readonly configAvailable: boolean;
	readonly holdingsComplete: boolean;
	readonly matchedShares: number | null;
	readonly unmatchedShares: number | null;
	readonly heavyOutcome: string | null;
	readonly vwapA: number | null;
	readonly vwapB: number | null;
	readonly pairVwap: number | null;
	readonly lockedEdgeCents: number | null;
	readonly buyFillsCount: number;
	readonly sellFillsCount: number;
	readonly restingOrdersCount: number;
	readonly desiredQuotesCount: number;
	readonly activeReason: string | null;
	readonly activeDetail: string | null;
	readonly activeReasonClass: AlgorithmTraceReasonClass;
	readonly hedgeCapBasis: AlgorithmTraceHedgeCapBasis;
	readonly desiredStandingSummary: string | null;
}

export interface AlgorithmMarketTraceDataQuality {
	readonly fillSource: AlgorithmTraceFillSource;
	readonly priceSeriesSource:
		| "market_price_history"
		| "execution_prices"
		| "none";
	readonly priceSeriesPoints: number;
	readonly fillsTruncated: boolean;
	readonly tradesTruncated: boolean;
	readonly restingOrdersTruncated: boolean;
}

export type AlgorithmTracePositionDirection =
	| "up"
	| "down"
	| "locked_profit"
	| "locked_loss"
	| "flat";

export interface AlgorithmTracePositionStep {
	readonly tsMs: number;
	readonly sharesA: number;
	readonly sharesB: number;
	readonly costUsdcA: number;
	readonly costUsdcB: number;
	readonly realizedPnlUsdc: number;
	readonly feesUsdc: number;
	readonly feesComplete: boolean;
	readonly basisComplete: boolean;
	readonly matchedShares: number;
	readonly netDeltaShares: number;
	readonly preferredDirection: AlgorithmTracePositionDirection;
	readonly breakevenProbA: number | null;
	readonly pnlAtYesWinUsdc: number;
	readonly pnlAtNoWinUsdc: number;
}

export interface AlgorithmMarketTrace {
	readonly schemaVersion: "algo-market-trace/v1";
	readonly algorithmId: string;
	readonly algorithmVersionId: string | null;
	readonly configHash: string | null;
	readonly engineVersion: string | null;
	readonly exitMechanism: AlgorithmExitMechanism;
	readonly conditionId: string;
	readonly marketTitle: string;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly asOfMs: number;
	readonly windowStartMs: number;
	readonly windowEndMs: number;
	readonly currentMidA: number | null;
	readonly priceSeries: readonly AlgorithmTracePricePoint[];
	readonly markers: readonly AlgorithmTraceMarker[];
	readonly lines: readonly AlgorithmTraceLine[];
	readonly zones: readonly AlgorithmTraceZone[];
	readonly positionTimeline?: readonly AlgorithmTracePositionStep[] | undefined;
	readonly summary: AlgorithmMarketTraceSummary;
	readonly dataQuality: AlgorithmMarketTraceDataQuality;
}

export const DEFAULT_TRACE_SVG_WIDTH = 960;
export const DEFAULT_TRACE_SVG_HEIGHT = 380;

export const TRACE_SVG_LAYOUT = {
	padLeft: 16,
	padTop: 40,
	padBottom: 38,
	padRight: 186,
	historyFraction: 0.72,
	pnlSubpaneHeight: 48,
	pnlSubpaneGap: 10,
} as const;
