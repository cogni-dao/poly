// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker`
 * Purpose: Strictly pure public barrel for the `market-maker` algorithm family.
 * Scope: Re-exports pure control descriptors, definition, schemas, defaults,
 *   and types only. Runtime modules live under `./runtime`.
 * @public
 */

export { MARKET_MAKER_CONTROL } from "./control";
export {
	MarketMakerConfigSchema,
	marketMakerDefinition,
	marketMakerPlugin,
} from "./definition";
export {
	joinMarketMakerInput,
	MARKET_MAKER_INPUT_CONTRACT_V2,
	MARKET_MAKER_INPUT_CONTRACT_V3,
	type MarketMakerFactOwnOrderV2,
	type MarketMakerFactsV2,
	type MarketMakerRunFactsV2,
	type MarketMakerTokenRunFactV2,
	splitMarketMakerInput,
} from "./planner/input-split";
export {
	cancelOffsetCentsV1,
	DEFAULT_FILLED_LEG_PAUSE_MS,
	DEFAULT_MARKET_MAKER_CONFIG,
	DEFAULT_REQUOTE_TICKS,
	isMarketMakerEarlyLive,
	MARKET_MAKER_ALGORITHM_ID,
	MARKET_MAKER_BLOCK_REASONS,
	MARKET_MAKER_BOOK_WINDOW_MS,
	MARKET_MAKER_NOT_STARTED_PERIODS,
	MARKET_MAKER_QUOTE_REASONS,
	MARKET_MAKER_REFUSAL_REASONS,
	MARKET_MAKER_STALE_AFTER_MS,
	MARKET_MAKER_VENUE_MIN_ORDER_USDC,
	type MarketMakerAccountFacts,
	type MarketMakerBlockReason,
	type MarketMakerBookFrame,
	type MarketMakerBookTop,
	type MarketMakerCancel,
	type MarketMakerConfig,
	type MarketMakerDiagnostics,
	type MarketMakerEffectiveParams,
	type MarketMakerEngineVersion,
	type MarketMakerEquitySizingConfig,
	type MarketMakerForeignExposure,
	type MarketMakerGameLifecyclePhase,
	type MarketMakerGameState,
	type MarketMakerHolding,
	type MarketMakerInput,
	type MarketMakerOwnOrder,
	type MarketMakerPlan,
	type MarketMakerQuote,
	type MarketMakerQuoteReason,
	type MarketMakerQuoteStyle,
	type MarketMakerReason,
	type MarketMakerRefusalReason,
	type MarketMakerTokenFacts,
	type MarketMakerTokenMetadata,
	marketMakerGameStateKey,
	resolveEffectiveMarketMakerParams,
} from "./planner/plan";
export {
	type HeldMarket,
	type HeldMarketVerdict,
	isMarketAdmissibleForV1,
	MARKET_RANKER_CONFIG,
	MARKET_RANKER_VERSION,
	type MarketAdmissionStage,
	type MarketRankerConfig,
	type MarketRankInput,
	type MarketRankRequest,
	type MarketRankResult,
	marketRankerHysteresisRule,
	type RankedMarket,
	rankMarkets,
	scoreMarket,
} from "./planner/rank-markets";
export {
	MARKET_MAKER_STALE_CHECK_VERSION,
	staleOwnedBids,
} from "./planner/stale-bids";
export * from "./presets";
export * from "./quant-health";
