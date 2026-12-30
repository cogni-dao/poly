// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/market-features`
 * Purpose: Pure streaming microstructure feature engine shared by live
 *   market-maker facts feeds and offline catalog replay.
 * @public
 */

export {
	classifyPricingRegimeFromSnapshot,
	classifyPricingRegimeSeries,
	createPricingRegimeClassifier,
	DEFAULT_PRICING_REGIME_CONFIG,
	isPricingRegimeToxic,
	type PricingRegime,
	type PricingRegimeActionPosture,
	type PricingRegimeBarObservation,
	type PricingRegimeClassifier,
	type PricingRegimeConfig,
	type PricingRegimeExternalFair,
	type PricingRegimeSignal,
	pricingRegimeActionPosture,
} from "./pricing-regime-classifier";
export {
	createStreamingFeatureEngine,
	type StreamingBookLevel,
	type StreamingBookObservation,
	type StreamingExternalFairObservation,
	type StreamingFeatureEngine,
	type StreamingFeatureEngineConfig,
	type StreamingFeatureSnapshot,
	type StreamingTradeObservation,
} from "./streaming-feature-engine";
