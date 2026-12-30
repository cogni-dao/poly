// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/fair-value/crypto-distribution-model`
 * Purpose: Pure causal fair-value model for crypto digital-above, digital-bucket,
 *   and one-touch barrier contracts using BS + unit-variance Student-t3 + GBM
 *   martingale blend, or optional full-smile Deribit SVI Breeden-Litzenberger
 *   guarded by Lee (2004) / Durrleman butterfly-free checks.
 * Scope: Zero I/O, zero `node:*`, zero clocks, relative `./` imports only.
 * Side-effects: none.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models,
 *   https://poly.cognidao.org/knowledge/deribit-svi-fair-value
 * @public
 */

import {
	buildFairValueEstimate,
	buildFairValueRefusal,
	type FairValueModel,
	type FairValueResult,
	validateCausalTimestamp,
} from "./contract";
import {
	clampProb,
	digitalAboveProb,
	digitalBucketProb,
	EPS,
	oneTouchGbmProb,
	oneTouchReflectionProb,
	type SviSliceParams,
	sviBreedenLitzenbergerAboveProb,
	sviInterpolatedBreedenLitzenbergerAboveProb,
} from "./math";

export const CRYPTO_DISTRIBUTION_MODEL_ID = "crypto-distribution" as const;
export const CRYPTO_DISTRIBUTION_MODEL_SEMVER = "1.0.0" as const;
export const CRYPTO_DISTRIBUTION_STATE_SCHEMA =
	"crypto-distribution-state" as const;

const MS_PER_YEAR = 365 * 86_400_000;

export type CryptoContractKind =
	| "digital_above"
	| "digital_bucket"
	| "one_touch_barrier";

/**
 * Raw SVI parameters `(a, b, rho, m, sigma)` expressed as uniform-time total
 * variance for `tYears`. Pass `diurnalVarianceMultiplier: 1` when the slice fit
 * is already diurnally scaled to prevent double-scaling.
 */
export interface CryptoSviSliceInput extends SviSliceParams {
	readonly forward: number;
	readonly tYears: number;
	readonly observedAtMs: number;
}

/**
 * Bracketing raw SVI slices straddling `expiryAtMs` (`lower.tYears <= rawTYears <= upper.tYears`).
 * Total variance is interpolated linearly with `varianceFraction` (default: calendar time
 * fraction); `diurnalVarianceMultiplier` is NOT applied on top so diurnal seasonality is
 * never double-counted.
 */
export interface CryptoSviBracketingSlicesInput {
	readonly lower: CryptoSviSliceInput;
	readonly upper: CryptoSviSliceInput;
	readonly varianceFraction?: number | null;
	readonly targetForward?: number | null;
}

export interface CryptoDistributionState {
	readonly contractKind: CryptoContractKind;
	readonly direction?: "above" | "below";
	readonly touchDir?: "up" | "down";
	readonly strike?: number;
	readonly lowStrike?: number;
	readonly highStrike?: number;
	readonly barrier?: number;
	readonly alreadyTouched?: boolean;
	readonly spot: number;
	readonly spotObservedAtMs: number;
	readonly sigmaShortAnn: number;
	readonly sigmaLongAnn?: number | null;
	readonly sigmaObservedAtMs: number;
	readonly expiryAtMs: number;
	readonly asOfMs: number;
	readonly diurnalVarianceMultiplier?: number;
	readonly sviSlice?: CryptoSviSliceInput | null;
	readonly sviBracketingSlices?: CryptoSviBracketingSlicesInput | null;
}

export interface CryptoDistributionParams {
	readonly maxSpotAgeMs: number;
	readonly maxSigmaAgeMs: number;
	readonly maxSviAgeMs: number;
	readonly shortVolWeight: number;
	readonly blendWeightT3: number;
	readonly minTimeYears: number;
	readonly minDurrlemanG: number;
	/** Maximum allowed ratio between `sviSlice.tYears` and `rawTYears` (>= 1). */
	readonly maxSviTimeRatio: number;
}

export const DEFAULT_CRYPTO_DISTRIBUTION_PARAMS: CryptoDistributionParams =
	Object.freeze({
		maxSpotAgeMs: 60_000,
		maxSigmaAgeMs: 3_600_000,
		maxSviAgeMs: 120_000,
		shortVolWeight: 0.5,
		blendWeightT3: 0.25,
		minTimeYears: 1 / (365 * 24 * 60),
		minDurrlemanG: 0,
		maxSviTimeRatio: 1.5,
	});

function areParamsValid(params: CryptoDistributionParams): boolean {
	return (
		Number.isFinite(params.maxSpotAgeMs) &&
		params.maxSpotAgeMs >= 0 &&
		Number.isFinite(params.maxSigmaAgeMs) &&
		params.maxSigmaAgeMs >= 0 &&
		Number.isFinite(params.maxSviAgeMs) &&
		params.maxSviAgeMs >= 0 &&
		Number.isFinite(params.shortVolWeight) &&
		params.shortVolWeight >= 0 &&
		params.shortVolWeight <= 1 &&
		Number.isFinite(params.blendWeightT3) &&
		params.blendWeightT3 >= 0 &&
		params.blendWeightT3 <= 1 &&
		Number.isFinite(params.minTimeYears) &&
		params.minTimeYears > 0 &&
		Number.isFinite(params.minDurrlemanG) &&
		params.minDurrlemanG >= 0 &&
		Number.isFinite(params.maxSviTimeRatio) &&
		params.maxSviTimeRatio >= 1
	);
}

function envelopeHalfSpread(values: readonly number[]): number {
	let minVal = Number.POSITIVE_INFINITY;
	let maxVal = Number.NEGATIVE_INFINITY;
	for (const v of values) {
		if (!Number.isFinite(v)) continue;
		if (v < minVal) minVal = v;
		if (v > maxVal) maxVal = v;
	}
	if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return 0;
	return 0.5 * (maxVal - minVal);
}

function fail(
	reason: Parameters<typeof buildFairValueRefusal>[0]["reason"],
	detail: string,
	asOfMs: number,
): FairValueResult {
	return buildFairValueRefusal({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		reason,
		detail,
		asOfMs,
	});
}

function evaluateSviPath(
	state: CryptoDistributionState,
	params: CryptoDistributionParams,
	rawTYears: number,
	diurnalMult: number,
	bsReference: number,
): FairValueResult {
	const svi = state.sviSlice as CryptoSviSliceInput;
	if (
		!Number.isFinite(svi.forward) ||
		svi.forward <= 0 ||
		!Number.isFinite(svi.tYears) ||
		svi.tYears <= 0
	) {
		return fail("invalid_state", "invalid_svi_forward_or_time", state.asOfMs);
	}
	const sviTimeRatio = svi.tYears / rawTYears;
	if (
		!Number.isFinite(sviTimeRatio) ||
		sviTimeRatio < 1 / params.maxSviTimeRatio ||
		sviTimeRatio > params.maxSviTimeRatio
	) {
		return fail("invalid_state", "svi_expiry_mismatch", state.asOfMs);
	}
	const timeScale = rawTYears / svi.tYears;
	const totalVarianceScale = timeScale * diurnalMult;
	const scaledParams: SviSliceParams = {
		a: svi.a * totalVarianceScale,
		b: svi.b * totalVarianceScale,
		rho: svi.rho,
		m: svi.m,
		sigma: svi.sigma,
	};
	const baseProvenance = {
		issuedAtMs: state.asOfMs,
		spotObservedAtMs: state.spotObservedAtMs,
		sigmaObservedAtMs: state.sigmaObservedAtMs,
		sviObservedAtMs: svi.observedAtMs,
		sviTimeRatio: Number(sviTimeRatio.toFixed(4)),
		timeScale: Number(timeScale.toFixed(6)),
		totalVarianceScale: Number(totalVarianceScale.toFixed(6)),
		diurnalVarianceMultiplier: diurnalMult,
	};

	if (state.contractKind === "digital_above") {
		const strike = state.strike as number;
		const k = Math.log(strike / svi.forward);
		const bl = sviBreedenLitzenbergerAboveProb(
			k,
			scaledParams,
			params.minDurrlemanG,
		);
		if (!bl.ok) {
			return fail("arbitrage_surface_violation", bl.detail, state.asOfMs);
		}
		const dir = state.direction ?? "above";
		const pStar = dir === "above" ? bl.prob : 1 - bl.prob;
		return buildFairValueEstimate({
			modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
			modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
			vertical: "crypto",
			pStar,
			uncertaintyProb: Math.max(0.005, 0.5 * Math.abs(pStar - bsReference)),
			sigmaLogit: Math.sqrt(bl.totalVariance),
			observedAtMs: Math.min(state.spotObservedAtMs, svi.observedAtMs),
			asOfMs: state.asOfMs,
			sourceId: "fair_value:crypto_svi_bl",
			regime: "svi_breeden_litzenberger",
			diagnostics: {
				contractKind: state.contractKind,
				logMoneyness: Number(k.toFixed(6)),
				durrlemanG: Number(bl.durrlemanG.toFixed(6)),
				wingMomentSlope: Number(bl.wingMomentSlope.toFixed(6)),
				totalVariance: Number(bl.totalVariance.toFixed(6)),
				...baseProvenance,
			},
		});
	}

	if (state.contractKind === "digital_bucket") {
		const lowStrike = state.lowStrike as number;
		const highStrike = state.highStrike as number;
		const kLow = Math.log(lowStrike / svi.forward);
		const kHigh = Math.log(highStrike / svi.forward);
		const blLow = sviBreedenLitzenbergerAboveProb(
			kLow,
			scaledParams,
			params.minDurrlemanG,
		);
		if (!blLow.ok) {
			return fail("arbitrage_surface_violation", blLow.detail, state.asOfMs);
		}
		const blHigh = sviBreedenLitzenbergerAboveProb(
			kHigh,
			scaledParams,
			params.minDurrlemanG,
		);
		if (!blHigh.ok) {
			return fail("arbitrage_surface_violation", blHigh.detail, state.asOfMs);
		}
		const rawBucket = blLow.prob - blHigh.prob;
		if (!Number.isFinite(rawBucket) || rawBucket < -EPS) {
			return fail(
				"arbitrage_surface_violation",
				"svi_negative_bucket_mass",
				state.asOfMs,
			);
		}
		const pStar = clampProb(rawBucket);
		return buildFairValueEstimate({
			modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
			modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
			vertical: "crypto",
			pStar,
			uncertaintyProb: Math.max(0.005, 0.5 * Math.abs(pStar - bsReference)),
			sigmaLogit: Math.sqrt(0.5 * (blLow.totalVariance + blHigh.totalVariance)),
			observedAtMs: Math.min(state.spotObservedAtMs, svi.observedAtMs),
			asOfMs: state.asOfMs,
			sourceId: "fair_value:crypto_svi_bl",
			regime: "svi_breeden_litzenberger",
			diagnostics: {
				contractKind: state.contractKind,
				rawBucketMass: Number(rawBucket.toFixed(6)),
				durrlemanGLow: Number(blLow.durrlemanG.toFixed(6)),
				durrlemanGHigh: Number(blHigh.durrlemanG.toFixed(6)),
				...baseProvenance,
			},
		});
	}

	const barrier = state.barrier as number;
	const touchDir = state.touchDir as "up" | "down";
	const k = Math.log(barrier / svi.forward);
	const bl = sviBreedenLitzenbergerAboveProb(
		k,
		scaledParams,
		params.minDurrlemanG,
	);
	if (!bl.ok) {
		return fail("arbitrage_surface_violation", bl.detail, state.asOfMs);
	}
	const pTouchSide = touchDir === "up" ? bl.prob : 1 - bl.prob;
	const pStar = clampProb(2 * pTouchSide);
	return buildFairValueEstimate({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		pStar,
		uncertaintyProb: Math.max(0.005, 0.5 * Math.abs(pStar - bsReference)),
		sigmaLogit: Math.sqrt(bl.totalVariance),
		observedAtMs: Math.min(state.spotObservedAtMs, svi.observedAtMs),
		asOfMs: state.asOfMs,
		sourceId: "fair_value:crypto_svi_reflection",
		regime: "svi_zero_drift_reflection",
		diagnostics: {
			contractKind: state.contractKind,
			logMoneyness: Number(k.toFixed(6)),
			durrlemanG: Number(bl.durrlemanG.toFixed(6)),
			wingMomentSlope: Number(bl.wingMomentSlope.toFixed(6)),
			zeroDriftApproximation: true,
			...baseProvenance,
		},
	});
}

function evaluateBracketingSviPath(
	state: CryptoDistributionState,
	params: CryptoDistributionParams,
	rawTYears: number,
	bsReference: number,
): FairValueResult {
	const bracket = state.sviBracketingSlices as CryptoSviBracketingSlicesInput;
	const { lower, upper } = bracket;
	if (
		!Number.isFinite(lower.forward) ||
		lower.forward <= 0 ||
		!Number.isFinite(upper.forward) ||
		upper.forward <= 0 ||
		!Number.isFinite(lower.tYears) ||
		lower.tYears <= 0 ||
		!Number.isFinite(upper.tYears) ||
		upper.tYears <= 0
	) {
		return fail("invalid_state", "invalid_svi_forward_or_time", state.asOfMs);
	}
	if (
		upper.tYears <= lower.tYears ||
		lower.tYears > rawTYears + EPS ||
		rawTYears > upper.tYears + EPS
	) {
		return fail("invalid_state", "svi_bracket_order_invalid", state.asOfMs);
	}
	let alpha: number;
	if (
		bracket.varianceFraction !== undefined &&
		bracket.varianceFraction !== null
	) {
		if (
			!Number.isFinite(bracket.varianceFraction) ||
			bracket.varianceFraction < 0 ||
			bracket.varianceFraction > 1
		) {
			return fail(
				"invalid_state",
				"invalid_svi_variance_fraction",
				state.asOfMs,
			);
		}
		alpha = bracket.varianceFraction;
	} else {
		alpha = Math.min(
			1,
			Math.max(0, (rawTYears - lower.tYears) / (upper.tYears - lower.tYears)),
		);
	}
	let targetForward: number;
	if (bracket.targetForward !== undefined && bracket.targetForward !== null) {
		if (!Number.isFinite(bracket.targetForward) || bracket.targetForward <= 0) {
			return fail("invalid_state", "invalid_svi_target_forward", state.asOfMs);
		}
		targetForward = bracket.targetForward;
	} else {
		targetForward = lower.forward * (upper.forward / lower.forward) ** alpha;
	}

	const obsAtMs = Math.min(
		state.spotObservedAtMs,
		lower.observedAtMs,
		upper.observedAtMs,
	);
	const baseProvenance = {
		issuedAtMs: state.asOfMs,
		spotObservedAtMs: state.spotObservedAtMs,
		sigmaObservedAtMs: state.sigmaObservedAtMs,
		sviLowerObservedAtMs: lower.observedAtMs,
		sviUpperObservedAtMs: upper.observedAtMs,
		lowerTYears: Number(lower.tYears.toFixed(6)),
		upperTYears: Number(upper.tYears.toFixed(6)),
		rawTYears: Number(rawTYears.toFixed(6)),
		varianceFraction: Number(alpha.toFixed(6)),
		targetForward: Number(targetForward.toFixed(4)),
	};

	if (state.contractKind === "digital_above") {
		const strike = state.strike as number;
		const k = Math.log(strike / targetForward);
		const bl = sviInterpolatedBreedenLitzenbergerAboveProb(
			k,
			lower,
			upper,
			alpha,
			params.minDurrlemanG,
		);
		if (!bl.ok) {
			return fail("arbitrage_surface_violation", bl.detail, state.asOfMs);
		}
		const dir = state.direction ?? "above";
		const pStar = dir === "above" ? bl.prob : 1 - bl.prob;
		return buildFairValueEstimate({
			modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
			modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
			vertical: "crypto",
			pStar,
			uncertaintyProb: Math.max(0.005, 0.5 * Math.abs(pStar - bsReference)),
			sigmaLogit: Math.sqrt(bl.totalVariance),
			observedAtMs: obsAtMs,
			asOfMs: state.asOfMs,
			sourceId: "fair_value:crypto_svi_interpolated_bl",
			regime: "svi_interpolated_breeden_litzenberger",
			diagnostics: {
				contractKind: state.contractKind,
				logMoneyness: Number(k.toFixed(6)),
				durrlemanG: Number(bl.durrlemanG.toFixed(6)),
				wingMomentSlope: Number(bl.wingMomentSlope.toFixed(6)),
				totalVariance: Number(bl.totalVariance.toFixed(6)),
				...baseProvenance,
			},
		});
	}

	if (state.contractKind === "digital_bucket") {
		const lowStrike = state.lowStrike as number;
		const highStrike = state.highStrike as number;
		const kLow = Math.log(lowStrike / targetForward);
		const kHigh = Math.log(highStrike / targetForward);
		const blLow = sviInterpolatedBreedenLitzenbergerAboveProb(
			kLow,
			lower,
			upper,
			alpha,
			params.minDurrlemanG,
		);
		if (!blLow.ok) {
			return fail("arbitrage_surface_violation", blLow.detail, state.asOfMs);
		}
		const blHigh = sviInterpolatedBreedenLitzenbergerAboveProb(
			kHigh,
			lower,
			upper,
			alpha,
			params.minDurrlemanG,
		);
		if (!blHigh.ok) {
			return fail("arbitrage_surface_violation", blHigh.detail, state.asOfMs);
		}
		const rawBucket = blLow.prob - blHigh.prob;
		if (!Number.isFinite(rawBucket) || rawBucket < -EPS) {
			return fail(
				"arbitrage_surface_violation",
				"svi_negative_bucket_mass",
				state.asOfMs,
			);
		}
		const pStar = clampProb(rawBucket);
		return buildFairValueEstimate({
			modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
			modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
			vertical: "crypto",
			pStar,
			uncertaintyProb: Math.max(0.005, 0.5 * Math.abs(pStar - bsReference)),
			sigmaLogit: Math.sqrt(0.5 * (blLow.totalVariance + blHigh.totalVariance)),
			observedAtMs: obsAtMs,
			asOfMs: state.asOfMs,
			sourceId: "fair_value:crypto_svi_interpolated_bl",
			regime: "svi_interpolated_breeden_litzenberger",
			diagnostics: {
				contractKind: state.contractKind,
				rawBucketMass: Number(rawBucket.toFixed(6)),
				durrlemanGLow: Number(blLow.durrlemanG.toFixed(6)),
				durrlemanGHigh: Number(blHigh.durrlemanG.toFixed(6)),
				...baseProvenance,
			},
		});
	}

	const barrier = state.barrier as number;
	const touchDir = state.touchDir as "up" | "down";
	const k = Math.log(barrier / targetForward);
	const bl = sviInterpolatedBreedenLitzenbergerAboveProb(
		k,
		lower,
		upper,
		alpha,
		params.minDurrlemanG,
	);
	if (!bl.ok) {
		return fail("arbitrage_surface_violation", bl.detail, state.asOfMs);
	}
	const pTouchSide = touchDir === "up" ? bl.prob : 1 - bl.prob;
	const pStar = clampProb(2 * pTouchSide);
	return buildFairValueEstimate({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		pStar,
		uncertaintyProb: Math.max(0.005, 0.5 * Math.abs(pStar - bsReference)),
		sigmaLogit: Math.sqrt(bl.totalVariance),
		observedAtMs: obsAtMs,
		asOfMs: state.asOfMs,
		sourceId: "fair_value:crypto_svi_interpolated_reflection",
		regime: "svi_interpolated_zero_drift_reflection",
		diagnostics: {
			contractKind: state.contractKind,
			logMoneyness: Number(k.toFixed(6)),
			durrlemanG: Number(bl.durrlemanG.toFixed(6)),
			wingMomentSlope: Number(bl.wingMomentSlope.toFixed(6)),
			zeroDriftApproximation: true,
			...baseProvenance,
		},
	});
}

/** Evaluate pure causal fair value for crypto digitals and one-touch barriers. */
export function evaluateCryptoDistributionFairValue(
	state: CryptoDistributionState,
	params: CryptoDistributionParams = DEFAULT_CRYPTO_DISTRIBUTION_PARAMS,
): FairValueResult {
	if (!areParamsValid(params)) {
		return fail("invalid_params", "invalid_crypto_model_params", state.asOfMs);
	}
	if (!Number.isFinite(state.asOfMs) || !Number.isFinite(state.expiryAtMs)) {
		return fail("invalid_state", "invalid_clock_fields", state.asOfMs);
	}
	if (!Number.isFinite(state.spot) || state.spot <= 0) {
		return fail("invalid_state", "invalid_spot", state.asOfMs);
	}
	if (!Number.isFinite(state.sigmaShortAnn) || state.sigmaShortAnn <= 0) {
		return fail("invalid_state", "invalid_sigma_short", state.asOfMs);
	}
	if (
		state.sigmaLongAnn !== undefined &&
		state.sigmaLongAnn !== null &&
		(!Number.isFinite(state.sigmaLongAnn) || state.sigmaLongAnn <= 0)
	) {
		return fail("invalid_state", "invalid_sigma_long", state.asOfMs);
	}
	const diurnalMult = state.diurnalVarianceMultiplier ?? 1;
	if (!Number.isFinite(diurnalMult) || diurnalMult <= 0) {
		return fail("invalid_state", "invalid_diurnal_multiplier", state.asOfMs);
	}

	const spotCheck = validateCausalTimestamp(
		state.spotObservedAtMs,
		state.asOfMs,
		params.maxSpotAgeMs,
		"spot",
	);
	if (!spotCheck.ok)
		return fail(spotCheck.reason, spotCheck.detail, state.asOfMs);

	const sigmaCheck = validateCausalTimestamp(
		state.sigmaObservedAtMs,
		state.asOfMs,
		params.maxSigmaAgeMs,
		"sigma",
	);
	if (!sigmaCheck.ok) {
		return fail(sigmaCheck.reason, sigmaCheck.detail, state.asOfMs);
	}

	if (state.sviSlice !== undefined && state.sviSlice !== null) {
		const sviCheck = validateCausalTimestamp(
			state.sviSlice.observedAtMs,
			state.asOfMs,
			params.maxSviAgeMs,
			"svi",
		);
		if (!sviCheck.ok) {
			return fail(sviCheck.reason, sviCheck.detail, state.asOfMs);
		}
	}
	if (
		state.sviBracketingSlices !== undefined &&
		state.sviBracketingSlices !== null
	) {
		const lowerCheck = validateCausalTimestamp(
			state.sviBracketingSlices.lower.observedAtMs,
			state.asOfMs,
			params.maxSviAgeMs,
			"svi_lower",
		);
		if (!lowerCheck.ok) {
			return fail(lowerCheck.reason, lowerCheck.detail, state.asOfMs);
		}
		const upperCheck = validateCausalTimestamp(
			state.sviBracketingSlices.upper.observedAtMs,
			state.asOfMs,
			params.maxSviAgeMs,
			"svi_upper",
		);
		if (!upperCheck.ok) {
			return fail(upperCheck.reason, upperCheck.detail, state.asOfMs);
		}
	}

	if (state.contractKind === "digital_above") {
		if (
			typeof state.strike !== "number" ||
			!Number.isFinite(state.strike) ||
			state.strike <= 0
		) {
			return fail("invalid_state", "invalid_strike", state.asOfMs);
		}
		if (
			state.direction !== undefined &&
			state.direction !== "above" &&
			state.direction !== "below"
		) {
			return fail("invalid_state", "invalid_direction", state.asOfMs);
		}
	} else if (state.contractKind === "digital_bucket") {
		if (
			typeof state.lowStrike !== "number" ||
			typeof state.highStrike !== "number" ||
			!Number.isFinite(state.lowStrike) ||
			!Number.isFinite(state.highStrike) ||
			state.lowStrike <= 0 ||
			state.lowStrike >= state.highStrike
		) {
			return fail("invalid_state", "invalid_bucket_strikes", state.asOfMs);
		}
	} else if (state.contractKind === "one_touch_barrier") {
		if (
			typeof state.barrier !== "number" ||
			!Number.isFinite(state.barrier) ||
			state.barrier <= 0
		) {
			return fail("invalid_state", "invalid_barrier", state.asOfMs);
		}
		if (state.touchDir !== "up" && state.touchDir !== "down") {
			return fail("invalid_state", "invalid_touch_direction", state.asOfMs);
		}
		const crossed =
			state.touchDir === "up"
				? state.spot >= state.barrier
				: state.spot <= state.barrier;
		if (state.alreadyTouched === true || crossed) {
			return buildFairValueEstimate({
				modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
				modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
				vertical: "crypto",
				pStar: 1,
				uncertaintyProb: 0,
				sigmaLogit: null,
				observedAtMs: state.spotObservedAtMs,
				asOfMs: state.asOfMs,
				sourceId: "fair_value:crypto_barrier_lock",
				regime: "barrier_already_touched",
				diagnostics: {
					contractKind: state.contractKind,
					alreadyTouchedFlag: state.alreadyTouched === true,
					spotCrossedBarrier: crossed,
					issuedAtMs: state.asOfMs,
					spotObservedAtMs: state.spotObservedAtMs,
					sigmaObservedAtMs: state.sigmaObservedAtMs,
				},
			});
		}
	} else {
		return fail(
			"unsupported_contract",
			"unknown_crypto_contract",
			state.asOfMs,
		);
	}

	const rawTYears = (state.expiryAtMs - state.asOfMs) / MS_PER_YEAR;
	if (rawTYears <= 0) {
		return fail("unsupported_contract", "at_or_past_expiry", state.asOfMs);
	}
	if (rawTYears < params.minTimeYears) {
		return fail("unsupported_contract", "below_min_time_horizon", state.asOfMs);
	}

	const sShort = state.sigmaShortAnn;
	const sLong =
		state.sigmaLongAnn !== undefined && state.sigmaLongAnn !== null
			? state.sigmaLongAnn
			: sShort;
	const sigmaEff = Math.sqrt(
		params.shortVolWeight * sShort * sShort +
			(1 - params.shortVolWeight) * sLong * sLong,
	);
	const tEffYears = rawTYears * diurnalMult;

	let bsPoint = 0.5;
	let uncertaintyProb = 0;
	let regime = "bs_student_t3_blend";

	if (state.contractKind === "digital_above") {
		const strike = state.strike as number;
		const dir = state.direction ?? "above";
		const pBs = digitalAboveProb(
			state.spot,
			strike,
			sigmaEff,
			tEffYears,
			dir,
			false,
		);
		const pT3 = digitalAboveProb(
			state.spot,
			strike,
			sigmaEff,
			tEffYears,
			dir,
			true,
		);
		bsPoint = (1 - params.blendWeightT3) * pBs + params.blendWeightT3 * pT3;
		uncertaintyProb = envelopeHalfSpread([
			digitalAboveProb(state.spot, strike, sShort, tEffYears, dir, false),
			digitalAboveProb(state.spot, strike, sLong, tEffYears, dir, false),
			digitalAboveProb(state.spot, strike, sShort, tEffYears, dir, true),
			digitalAboveProb(state.spot, strike, sLong, tEffYears, dir, true),
		]);
	} else if (state.contractKind === "digital_bucket") {
		const lowStrike = state.lowStrike as number;
		const highStrike = state.highStrike as number;
		const pBs = digitalBucketProb(
			state.spot,
			lowStrike,
			highStrike,
			sigmaEff,
			tEffYears,
			false,
		);
		const pT3 = digitalBucketProb(
			state.spot,
			lowStrike,
			highStrike,
			sigmaEff,
			tEffYears,
			true,
		);
		bsPoint = (1 - params.blendWeightT3) * pBs + params.blendWeightT3 * pT3;
		uncertaintyProb = envelopeHalfSpread([
			digitalBucketProb(
				state.spot,
				lowStrike,
				highStrike,
				sShort,
				tEffYears,
				false,
			),
			digitalBucketProb(
				state.spot,
				lowStrike,
				highStrike,
				sLong,
				tEffYears,
				false,
			),
			digitalBucketProb(
				state.spot,
				lowStrike,
				highStrike,
				sShort,
				tEffYears,
				true,
			),
			digitalBucketProb(
				state.spot,
				lowStrike,
				highStrike,
				sLong,
				tEffYears,
				true,
			),
		]);
	} else {
		const barrier = state.barrier as number;
		const touchDir = state.touchDir as "up" | "down";
		const pGbm = oneTouchGbmProb(
			state.spot,
			barrier,
			sigmaEff,
			tEffYears,
			touchDir,
		);
		const pReflT3 = oneTouchReflectionProb(
			state.spot,
			barrier,
			sigmaEff,
			tEffYears,
			true,
		);
		bsPoint =
			(1 - params.blendWeightT3) * pGbm + params.blendWeightT3 * pReflT3;
		uncertaintyProb = envelopeHalfSpread([
			oneTouchGbmProb(state.spot, barrier, sShort, tEffYears, touchDir),
			oneTouchGbmProb(state.spot, barrier, sLong, tEffYears, touchDir),
			oneTouchReflectionProb(state.spot, barrier, sShort, tEffYears, true),
			oneTouchReflectionProb(state.spot, barrier, sLong, tEffYears, true),
		]);
		regime = "gbm_reflection_t3_blend";
	}

	if (
		state.sviBracketingSlices !== undefined &&
		state.sviBracketingSlices !== null
	) {
		return evaluateBracketingSviPath(state, params, rawTYears, bsPoint);
	}
	if (state.sviSlice !== undefined && state.sviSlice !== null) {
		return evaluateSviPath(state, params, rawTYears, diurnalMult, bsPoint);
	}

	return buildFairValueEstimate({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		pStar: bsPoint,
		uncertaintyProb,
		sigmaLogit: sigmaEff * Math.sqrt(tEffYears),
		observedAtMs: Math.min(state.spotObservedAtMs, state.sigmaObservedAtMs),
		asOfMs: state.asOfMs,
		sourceId: "fair_value:crypto_distribution",
		regime,
		diagnostics: {
			contractKind: state.contractKind,
			sigmaEff: Number(sigmaEff.toFixed(6)),
			rawTYears: Number(rawTYears.toFixed(6)),
			tEffYears: Number(tEffYears.toFixed(6)),
			diurnalVarianceMultiplier: diurnalMult,
			blendWeightT3: params.blendWeightT3,
			issuedAtMs: state.asOfMs,
			spotObservedAtMs: state.spotObservedAtMs,
			sigmaObservedAtMs: state.sigmaObservedAtMs,
		},
	});
}

export const cryptoDistributionFairValueModel: FairValueModel<
	CryptoDistributionState,
	CryptoDistributionParams
> = Object.freeze({
	modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
	modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
	vertical: "crypto",
	stateSchemaVersion: CRYPTO_DISTRIBUTION_STATE_SCHEMA,
	defaultParams: DEFAULT_CRYPTO_DISTRIBUTION_PARAMS,
	evaluate: evaluateCryptoDistributionFairValue,
});
