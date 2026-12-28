// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/selectors/market-classifier`
 * Purpose: Public barrel for the pure, append-only versioned `market-classifier`
 *   3-axis `MarketProfile` taxonomy.
 * Scope: Re-exports only. Zero I/O, no clock, no algorithm-family or guard imports.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-selector-contract,
 *   https://poly.cognidao.org/work/items/task.1791071395
 * @public
 */

export const MARKET_CLASSIFIER_SELECTOR_ID = "market-classifier";

export {
	ANCHOR_PRECEDENCE,
	classifyMarket,
	MARKET_ANCHOR_KINDS,
	MARKET_CLASSIFIER_CONFIG,
	MARKET_CLASSIFIER_CUSTOM_VERSION,
	MARKET_CLASSIFIER_VERSION,
	MARKET_FEE_TIERS,
	MARKET_PAYOFF_KINDS,
	MARKET_PRICE_BANDS,
	MARKET_REGIMES,
	MARKET_VERTICALS,
	type MarketAnchorKind,
	type MarketClassifierConfig,
	type MarketClassifierInput,
	type MarketFeeTier,
	type MarketPayoffKind,
	type MarketPriceBand,
	type MarketProfile,
	type MarketRegime,
	type MarketStateProfile,
	type MarketStructureProfile,
	type MarketVertical,
} from "./rules/classify-market";
export {
	classifyMarketAtVersion,
	MARKET_CLASSIFIER_ABSENT_VERSION,
	MARKET_CLASSIFIER_LATEST_VERSION,
	MARKET_CLASSIFIER_VERSIONS,
	type MarketClassifierVersion,
	resolveMarketClassifierVersion,
} from "./versions";
