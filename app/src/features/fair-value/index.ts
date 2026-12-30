// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/fair-value`
 * Purpose: Pure, zero-I/O public barrel for Poly's causal `FairValueModel` contract,
 *   closed-form probability math, Priority 1 vertical models, and OOS calibration harness.
 * Scope: Zero I/O, zero `node:*`, zero clocks, zero cross-feature imports.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models
 * @public
 */

import { cryptoDistributionFairValueModel } from "./crypto-distribution-model";
import { negriskParityFairValueModel } from "./negrisk-parity-model";
import { sportsGameStateFairValueModel } from "./sports-game-state-model";
import { weatherMetarDistributionFairValueModel } from "./weather-metar-distribution-model";

export * from "./calibration";
export * from "./contract";
export * from "./crypto-distribution-model";
export * from "./math";
export * from "./negrisk-parity-model";
export * from "./sports-game-state-model";
export * from "./weather-metar-distribution-model";

export const FAIR_VALUE_MODEL_REGISTRY = Object.freeze({
	[cryptoDistributionFairValueModel.modelId]: cryptoDistributionFairValueModel,
	[weatherMetarDistributionFairValueModel.modelId]:
		weatherMetarDistributionFairValueModel,
	[negriskParityFairValueModel.modelId]: negriskParityFairValueModel,
	[sportsGameStateFairValueModel.modelId]: sportsGameStateFairValueModel,
});
