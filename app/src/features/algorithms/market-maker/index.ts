// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker`
 * Purpose: Strictly pure public barrel for the `market-maker` algorithm family.
 * Scope: Re-exports pure control descriptors, definition, schemas, defaults,
 *   and types only. Runtime modules live under `./runtime`.
 * @public
 */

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
	type RankedMarket,
	rankMarkets,
	scoreMarket,
} from "../selectors";
export { MARKET_MAKER_CONTROL } from "./control";
export {
	MarketMakerConfigSchema,
	marketMakerDefinition,
	marketMakerPlugin,
} from "./definition";
export type {
	MarketMakerEntryConfig,
	MarketMakerEntryPhase,
} from "./entry-config";
export {
	LOGIT_OSCILLATOR_CYCLE_REASON_CLASSES,
	LOGIT_OSCILLATOR_CYCLE_REASONS,
	type LogitOscillatorAnchorMode,
	type LogitOscillatorCycleConfig,
	type LogitOscillatorCycleInput,
	type LogitOscillatorCycleReason,
	type LogitOscillatorFeatureSnapshot,
	type LogitOscillatorSellCycleMode,
	planLogitOscillatorCycle,
	staleOwnedLogitOscillatorOrders,
} from "./logit-oscillator-cycle-maker";
export {
	joinMarketMakerInput,
	MARKET_MAKER_INPUT_CONTRACT_V2,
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
	type MarketMakerEngineVersion,
	type MarketMakerForeignExposure,
	type MarketMakerGameLifecyclePhase,
	type MarketMakerGameState,
	type MarketMakerHolding,
	type MarketMakerInput,
	type MarketMakerOwnOrder,
	type MarketMakerPlan,
	type MarketMakerQuote,
	type MarketMakerQuoteReason,
	type MarketMakerReason,
	type MarketMakerRefusalReason,
	type MarketMakerTokenFacts,
	type MarketMakerTokenMetadata,
	marketMakerGameStateKey,
} from "./planner/plan";
export {
	MARKET_MAKER_STALE_CHECK_VERSION,
	staleOwnedBids,
} from "./planner/stale-bids";
export * from "./presets";
export * from "./quant-health";
export { MARKET_MAKER_REASON_CLASSES } from "./reason-classes";
export {
	DEFAULT_BOOST_BAND_MAX,
	DEFAULT_BOOST_BAND_MIN,
	joinMarketMakerRewardsInput,
	MARKET_MAKER_REWARDS_REASON_CLASSES,
	MARKET_MAKER_REWARDS_REASONS,
	type MarketMakerExternalSignals,
	type MarketMakerRewardsBandConfig,
	type MarketMakerRewardsConfig,
	type MarketMakerRewardsFacts,
	type MarketMakerRewardsFactsV2,
	type MarketMakerRewardsInput,
	type MarketMakerRewardsReason,
	type MarketMakerRewardsRunFactsV2,
	type MarketMakerWeatherFloorConfig,
	type MarketMakerWeatherFloorFact,
	planRewardsOverlay,
	type RewardsOverlayPlan,
	splitMarketMakerRewardsInput,
	staleOwnedRewardsBids,
} from "./rewards-overlay";
export {
	DEFAULT_POST_SELL_COOLDOWN_MS,
	DEFAULT_SELL_MIN_TP_CENTS,
	DEFAULT_SELL_STRICT_TP_CAP_GUARD,
	DEFAULT_V3_ADVERSE_FREEZE_CENTS,
	DEFAULT_V3_GAMMA,
	DEFAULT_V3_MAX_FEED_AGE_MS,
	DEFAULT_V3_QUEUE_COST_CENTS,
	DEFAULT_V3_SELL_UNWIND_ENABLED,
	DEFAULT_V3_SKEW_MAX_LOGIT,
	joinMarketMakerV3Input,
	MARKET_MAKER_V3_REASON_CLASSES,
	MARKET_MAKER_V3_REASONS,
	type MarketMakerExternalFairFact,
	type MarketMakerV3AllReason,
	type MarketMakerV3Cancel,
	type MarketMakerV3Config,
	type MarketMakerV3Diagnostics,
	type MarketMakerV3EngineVersion,
	type MarketMakerV3FactsV2,
	type MarketMakerV3Input,
	type MarketMakerV3OwnOrder,
	type MarketMakerV3Reason,
	type MarketMakerV3RunFactsV2,
	type MarketMakerV3SellQuote,
	planV3Intelligent,
	splitMarketMakerV3Input,
	staleOwnedV3Bids,
	type V3IntelligentPlan,
} from "./v3-intelligent";
