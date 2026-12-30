// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/rewards-maker/regime-gate`
 * Purpose: Pure Layer 2 pricing-regime classification seam for
 *   `poly.rewards-maker`, kept outside `planner/` so `planner/` preserves
 *   `relativeOnly: true` (`task.1791071432`).
 * Scope: Pure. Zero I/O, zero clocks, zero randomness.
 * @public
 */

import {
	classifyPricingRegimeFromSnapshot,
	isPricingRegimeToxic,
	type PricingRegimeSignal,
	type StreamingFeatureSnapshot,
} from "../../market-features";
import {
	planRewardsMakerQuotes,
	type RewardsMakerConfig,
	type RewardsMakerInput,
	type RewardsMakerPlan,
	type RewardsMakerPricingRegime,
} from "./planner/plan";

export interface RewardsMakerFeatureInput extends RewardsMakerInput {
	readonly yesFeatures?: StreamingFeatureSnapshot | null | undefined;
	readonly noFeatures?: StreamingFeatureSnapshot | null | undefined;
}

function isFresh(
	observedAtMs: number | null,
	nowMs: number,
	maxAgeMs: number,
): boolean {
	return (
		observedAtMs !== null &&
		Number.isFinite(observedAtMs) &&
		Number.isFinite(nowMs) &&
		Number.isFinite(maxAgeMs) &&
		observedAtMs <= nowMs &&
		nowMs - observedAtMs <= maxAgeMs
	);
}

function toPricingRegime(
	sig: PricingRegimeSignal,
): RewardsMakerPricingRegime {
	return {
		regime: sig.regime,
		warmedUp: sig.warmedUp,
		trendScore: sig.trendScore,
		reversionScore: sig.reversionScore,
		shockProb: sig.shockProb,
		confidence: sig.confidence,
		externalFairBasisCents: sig.externalFairBasisCents,
	};
}

/**
 * Evaluates dual-token `StreamingFeatureSnapshot` inputs into a structural
 * `pricingRegime` when `config.regimeFreezeEnabled === true` and
 * `input.pricingRegime === undefined`. Fails closed (`pricingRegime: null`)
 * unless BOTH tokens are present, fresh within `config.staleBookMs`, warmed up,
 * and `stationary_chop`.
 */
export function planRewardsMakerWithFeatures(args: {
	readonly input: RewardsMakerFeatureInput;
	readonly config: RewardsMakerConfig;
}): RewardsMakerPlan {
	const { input, config } = args;
	const { yesFeatures, noFeatures, ...baseInput } = input;
	if (
		config.regimeFreezeEnabled !== true ||
		baseInput.pricingRegime !== undefined
	) {
		return planRewardsMakerQuotes({ input: baseInput, config });
	}
	// Strict dual-token requirement: both YES and NO snapshots must be present and fresh.
	if (
		yesFeatures == null ||
		noFeatures == null ||
		!isFresh(yesFeatures.observedAtMs, baseInput.nowMs, config.staleBookMs) ||
		!isFresh(noFeatures.observedAtMs, baseInput.nowMs, config.staleBookMs)
	) {
		return planRewardsMakerQuotes({
			input: { ...baseInput, pricingRegime: null },
			config,
		});
	}
	const yesSig = classifyPricingRegimeFromSnapshot(yesFeatures);
	const noSig = classifyPricingRegimeFromSnapshot(noFeatures);
	const chosen =
		!yesSig.warmedUp || isPricingRegimeToxic(yesSig)
			? yesSig
			: !noSig.warmedUp || isPricingRegimeToxic(noSig)
				? noSig
				: yesSig.confidence <= noSig.confidence
					? yesSig
					: noSig;
	return planRewardsMakerQuotes({
		input: { ...baseInput, pricingRegime: toPricingRegime(chosen) },
		config,
	});
}
