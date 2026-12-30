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
	type FairValueRefusal,
	type FairValueResult,
	toExternalFairFact,
	validateCausalTimestamp,
} from "./contract";
import {
	aggregateKlinesToHourlyRv,
	applyBreedenLitzenbergerSkewAdjustment,
	blendTotalVariance,
	buildCausalDiurnalVarianceProfile,
	type CryptoKlineBar,
	clampProb,
	computeCarryAnchoredForward,
	computeDiurnalVarianceFraction,
	computeDiurnalVarianceMultiplier,
	computeRealizedVolFromHourlyRv,
	type DiurnalVarianceProfile,
	digitalAboveProb,
	digitalBucketProb,
	EPS,
	fitRawSviSlice,
	type HourlyRealizedVarianceBar,
	type HourlyVarianceSample,
	oneTouchDriftedGbmProb,
	oneTouchGbmProb,
	oneTouchReflectionProb,
	oneTouchStudentT3ScaleMixtureProb,
	type SviFitPoint,
	type SviSliceParams,
	sviBreedenLitzenbergerAboveProb,
	sviInterpolatedBreedenLitzenbergerAboveProb,
} from "./math";

export const CRYPTO_DISTRIBUTION_MODEL_ID = "crypto-distribution" as const;
export const CRYPTO_DISTRIBUTION_MODEL_SEMVER = "1.0.0" as const;
export const CRYPTO_DISTRIBUTION_STATE_SCHEMA =
	"crypto-distribution-state" as const;
/**
 * Frozen DEV-calibrated weight on the RV leg inside `rv_svi_total_var_ensemble`
 * from story.5074 Slice 3b hosted EU run `8b74dede` (`nDev=442`, `nHoldout=221`,
 * `0` overlap). Live capital remains `BLOCK RELEASE` until Layer 1 clears Bonferroni.
 */
export const DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_WEIGHT = 0.38;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;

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
	readonly varianceFraction?: number | null | undefined;
	readonly targetForward?: number | null | undefined;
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
	readonly forward?: number | null | undefined;
	readonly sigmaShortAnn: number;
	readonly sigmaLongAnn?: number | null | undefined;
	readonly sigmaObservedAtMs: number;
	readonly expiryAtMs: number;
	readonly asOfMs: number;
	readonly diurnalVarianceMultiplier?: number;
	readonly driftAnn?: number | null | undefined;
	readonly monitoringStepYears?: number | null | undefined;
	readonly barrierPricingMode?: "reflection" | "drifted_sv_t3_bgk";
	readonly sviSlice?: CryptoSviSliceInput | null | undefined;
	readonly sviBracketingSlices?:
		| CryptoSviBracketingSlicesInput
		| null
		| undefined;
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
	/** Optional multiplicative variance-risk-premium / vol scaling factor for one-touch barriers (> 0). */
	readonly barrierVolScale?: number;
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
		params.maxSviTimeRatio >= 1 &&
		(params.barrierVolScale === undefined ||
			(Number.isFinite(params.barrierVolScale) && params.barrierVolScale > 0))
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
				sviSlopeWp: Number(bl.slopeWp.toFixed(6)),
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
	const naiveReflectionProb = clampProb(2 * pTouchSide);
	if (state.barrierPricingMode === "drifted_sv_t3_bgk") {
		const driftAnn = state.driftAnn ?? 0;
		const monitoringStepYears = state.monitoringStepYears ?? 0;
		const volScale = params.barrierVolScale ?? 1;
		const sigmaIv = Math.sqrt(bl.totalVariance / rawTYears);
		const sigmaAdj = sigmaIv * volScale;
		const pGbm = oneTouchDriftedGbmProb(
			state.spot,
			barrier,
			sigmaAdj,
			rawTYears,
			touchDir,
			driftAnn,
			monitoringStepYears,
		);
		const pSvT3 = oneTouchStudentT3ScaleMixtureProb(
			state.spot,
			barrier,
			sigmaAdj,
			rawTYears,
			touchDir,
			driftAnn,
			monitoringStepYears,
		);
		const pStar = clampProb(
			(1 - params.blendWeightT3) * pGbm + params.blendWeightT3 * pSvT3,
		);
		return buildFairValueEstimate({
			modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
			modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
			vertical: "crypto",
			pStar,
			uncertaintyProb: Math.max(0.005, 0.5 * Math.abs(pStar - bsReference)),
			sigmaLogit: Math.sqrt(bl.totalVariance) * volScale,
			observedAtMs: Math.min(state.spotObservedAtMs, svi.observedAtMs),
			asOfMs: state.asOfMs,
			sourceId: "fair_value:crypto_svi_barrier_drifted_t3_bgk",
			regime: "svi_barrier_drifted_sv_t3_bgk",
			diagnostics: {
				contractKind: state.contractKind,
				logMoneyness: Number(k.toFixed(6)),
				durrlemanG: Number(bl.durrlemanG.toFixed(6)),
				wingMomentSlope: Number(bl.wingMomentSlope.toFixed(6)),
				totalVariance: Number(bl.totalVariance.toFixed(6)),
				sigmaIv: Number(sigmaIv.toFixed(6)),
				barrierVolScale: volScale,
				driftAnn,
				monitoringStepYears,
				naiveReflectionProb: Number(naiveReflectionProb.toFixed(6)),
				...baseProvenance,
			},
		});
	}
	return buildFairValueEstimate({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		pStar: naiveReflectionProb,
		uncertaintyProb: Math.max(
			0.005,
			0.5 * Math.abs(naiveReflectionProb - bsReference),
		),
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
				sviSlopeWp: Number(bl.slopeWp.toFixed(6)),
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
	const naiveReflectionProb = clampProb(2 * pTouchSide);
	if (state.barrierPricingMode === "drifted_sv_t3_bgk") {
		const driftAnn = state.driftAnn ?? 0;
		const monitoringStepYears = state.monitoringStepYears ?? 0;
		const volScale = params.barrierVolScale ?? 1;
		const sigmaIv = Math.sqrt(bl.totalVariance / rawTYears);
		const sigmaAdj = sigmaIv * volScale;
		const pGbm = oneTouchDriftedGbmProb(
			state.spot,
			barrier,
			sigmaAdj,
			rawTYears,
			touchDir,
			driftAnn,
			monitoringStepYears,
		);
		const pSvT3 = oneTouchStudentT3ScaleMixtureProb(
			state.spot,
			barrier,
			sigmaAdj,
			rawTYears,
			touchDir,
			driftAnn,
			monitoringStepYears,
		);
		const pStar = clampProb(
			(1 - params.blendWeightT3) * pGbm + params.blendWeightT3 * pSvT3,
		);
		return buildFairValueEstimate({
			modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
			modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
			vertical: "crypto",
			pStar,
			uncertaintyProb: Math.max(0.005, 0.5 * Math.abs(pStar - bsReference)),
			sigmaLogit: Math.sqrt(bl.totalVariance) * volScale,
			observedAtMs: obsAtMs,
			asOfMs: state.asOfMs,
			sourceId: "fair_value:crypto_svi_interp_barrier_drifted_t3_bgk",
			regime: "svi_interp_barrier_drifted_sv_t3_bgk",
			diagnostics: {
				contractKind: state.contractKind,
				logMoneyness: Number(k.toFixed(6)),
				durrlemanG: Number(bl.durrlemanG.toFixed(6)),
				wingMomentSlope: Number(bl.wingMomentSlope.toFixed(6)),
				totalVariance: Number(bl.totalVariance.toFixed(6)),
				sigmaIv: Number(sigmaIv.toFixed(6)),
				barrierVolScale: volScale,
				driftAnn,
				monitoringStepYears,
				naiveReflectionProb: Number(naiveReflectionProb.toFixed(6)),
				...baseProvenance,
			},
		});
	}
	return buildFairValueEstimate({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		pStar: naiveReflectionProb,
		uncertaintyProb: Math.max(
			0.005,
			0.5 * Math.abs(naiveReflectionProb - bsReference),
		),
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
	if (
		state.forward !== undefined &&
		state.forward !== null &&
		(!Number.isFinite(state.forward) || state.forward <= 0)
	) {
		return fail("invalid_state", "invalid_forward", state.asOfMs);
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
	if (
		state.driftAnn !== undefined &&
		state.driftAnn !== null &&
		!Number.isFinite(state.driftAnn)
	) {
		return fail("invalid_state", "invalid_drift", state.asOfMs);
	}
	if (
		state.monitoringStepYears !== undefined &&
		state.monitoringStepYears !== null &&
		(!Number.isFinite(state.monitoringStepYears) ||
			state.monitoringStepYears < 0)
	) {
		return fail("invalid_state", "invalid_monitoring_step", state.asOfMs);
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
	const hasExplicitForward =
		state.forward !== undefined && state.forward !== null;
	const baseAnchor = hasExplicitForward
		? (state.forward as number)
		: state.spot;
	const digitalDriftAnn = state.driftAnn ?? 0;
	const forwardAnchor =
		digitalDriftAnn !== 0
			? baseAnchor * Math.exp(digitalDriftAnn * rawTYears)
			: baseAnchor;

	let bsPoint = 0.5;
	let uncertaintyProb = 0;
	let regime = "bs_student_t3_blend";

	if (state.contractKind === "digital_above") {
		if (!Number.isFinite(forwardAnchor) || forwardAnchor <= 0) {
			return fail("invalid_state", "invalid_forward_anchor", state.asOfMs);
		}
		const strike = state.strike as number;
		const dir = state.direction ?? "above";
		const pBs = digitalAboveProb(
			forwardAnchor,
			strike,
			sigmaEff,
			tEffYears,
			dir,
			false,
		);
		const pT3 = digitalAboveProb(
			forwardAnchor,
			strike,
			sigmaEff,
			tEffYears,
			dir,
			true,
		);
		bsPoint = (1 - params.blendWeightT3) * pBs + params.blendWeightT3 * pT3;
		uncertaintyProb = envelopeHalfSpread([
			digitalAboveProb(forwardAnchor, strike, sShort, tEffYears, dir, false),
			digitalAboveProb(forwardAnchor, strike, sLong, tEffYears, dir, false),
			digitalAboveProb(forwardAnchor, strike, sShort, tEffYears, dir, true),
			digitalAboveProb(forwardAnchor, strike, sLong, tEffYears, dir, true),
		]);
	} else if (state.contractKind === "digital_bucket") {
		if (!Number.isFinite(forwardAnchor) || forwardAnchor <= 0) {
			return fail("invalid_state", "invalid_forward_anchor", state.asOfMs);
		}
		const lowStrike = state.lowStrike as number;
		const highStrike = state.highStrike as number;
		const pBs = digitalBucketProb(
			forwardAnchor,
			lowStrike,
			highStrike,
			sigmaEff,
			tEffYears,
			false,
		);
		const pT3 = digitalBucketProb(
			forwardAnchor,
			lowStrike,
			highStrike,
			sigmaEff,
			tEffYears,
			true,
		);
		bsPoint = (1 - params.blendWeightT3) * pBs + params.blendWeightT3 * pT3;
		uncertaintyProb = envelopeHalfSpread([
			digitalBucketProb(
				forwardAnchor,
				lowStrike,
				highStrike,
				sShort,
				tEffYears,
				false,
			),
			digitalBucketProb(
				forwardAnchor,
				lowStrike,
				highStrike,
				sLong,
				tEffYears,
				false,
			),
			digitalBucketProb(
				forwardAnchor,
				lowStrike,
				highStrike,
				sShort,
				tEffYears,
				true,
			),
			digitalBucketProb(
				forwardAnchor,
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
		if (state.barrierPricingMode === "drifted_sv_t3_bgk") {
			const driftAnn = state.driftAnn ?? 0;
			const monitoringStepYears = state.monitoringStepYears ?? 0;
			const volScale = params.barrierVolScale ?? 1;
			const sShortAdj = sShort * volScale;
			const sLongAdj = sLong * volScale;
			const sigmaEffAdj = sigmaEff * volScale;
			const pGbm = oneTouchDriftedGbmProb(
				state.spot,
				barrier,
				sigmaEffAdj,
				tEffYears,
				touchDir,
				driftAnn,
				monitoringStepYears,
			);
			const pSvT3 = oneTouchStudentT3ScaleMixtureProb(
				state.spot,
				barrier,
				sigmaEffAdj,
				tEffYears,
				touchDir,
				driftAnn,
				monitoringStepYears,
			);
			bsPoint =
				(1 - params.blendWeightT3) * pGbm + params.blendWeightT3 * pSvT3;
			uncertaintyProb = envelopeHalfSpread([
				oneTouchDriftedGbmProb(
					state.spot,
					barrier,
					sShortAdj,
					tEffYears,
					touchDir,
					driftAnn,
					monitoringStepYears,
				),
				oneTouchDriftedGbmProb(
					state.spot,
					barrier,
					sLongAdj,
					tEffYears,
					touchDir,
					driftAnn,
					monitoringStepYears,
				),
				oneTouchStudentT3ScaleMixtureProb(
					state.spot,
					barrier,
					sShortAdj,
					tEffYears,
					touchDir,
					driftAnn,
					monitoringStepYears,
				),
				oneTouchStudentT3ScaleMixtureProb(
					state.spot,
					barrier,
					sLongAdj,
					tEffYears,
					touchDir,
					driftAnn,
					monitoringStepYears,
				),
			]);
			regime = "gbm_sv_t3_bgk_blend";
		} else {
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

	const isDriftedBarrier =
		state.contractKind === "one_touch_barrier" &&
		state.barrierPricingMode === "drifted_sv_t3_bgk";
	const volScaleOut = isDriftedBarrier ? (params.barrierVolScale ?? 1) : 1;
	return buildFairValueEstimate({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		pStar: bsPoint,
		uncertaintyProb,
		sigmaLogit: sigmaEff * volScaleOut * Math.sqrt(tEffYears),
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
			...(isDriftedBarrier
				? {
						driftAnn: state.driftAnn ?? 0,
						monitoringStepYears: state.monitoringStepYears ?? 0,
						barrierVolScale: volScaleOut,
					}
				: state.contractKind !== "one_touch_barrier" &&
						(hasExplicitForward || digitalDriftAnn !== 0)
					? {
							forwardAnchor: Number(forwardAnchor.toFixed(6)),
							driftAnn: digitalDriftAnn,
						}
					: {}),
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

export type CryptoCarrySignalMode =
	| "rn_blend"
	| "rn_dated"
	| "rn_funding"
	| "perp_basis"
	| "funding_minus_dated";

export interface CryptoForwardCarrySnapshot {
	readonly observedAtMs: number;
	readonly datedCarryAnn?: number | null | undefined;
	readonly deribitFundingAnn?: number | null | undefined;
	readonly binanceFundingAnn?: number | null | undefined;
	readonly deribitPerpBasis?: number | null | undefined;
	readonly binancePerpBasis?: number | null | undefined;
	readonly indexPrice?: number | null | undefined;
}

export interface CryptoCarryAnchorConfig {
	readonly signalMode?: CryptoCarrySignalMode | undefined;
	readonly driftBeta?: number | undefined;
	readonly maxAbsCarryAnn?: number | undefined;
	readonly maxAbsDriftAnn?: number | undefined;
	readonly maxCarryAgeMs?: number | undefined;
}

export type CryptoCarryResolutionResult =
	| {
			readonly ok: true;
			readonly rnCarryAnn: number;
			readonly fundingBlendAnn: number | null;
			readonly perpBasis: number;
			readonly forwardRn: number;
			readonly signalAnn: number;
			readonly driftAnn: number;
			readonly anchoredForward: number;
			readonly observedAtMs: number;
	  }
	| {
			readonly ok: false;
			readonly reason: Parameters<typeof buildFairValueRefusal>[0]["reason"];
			readonly detail: string;
	  };

const DEFAULT_MAX_CARRY_AGE_MS = 300_000;
const DEFAULT_MAX_ABS_CARRY_ANN = 1.5;
const DEFAULT_MAX_ABS_DRIFT_ANN = 2.0;
const DEFAULT_MAX_ABS_PERP_BASIS = 0.05;
const DEFAULT_MAX_FORWARD_LOG_SHIFT = 0.25;

function clampSymmetric(value: number, maxAbs: number): number {
	return Math.max(-maxAbs, Math.min(maxAbs, value));
}

function meanOfFiniteOptional(
	values: readonly (number | null | undefined)[],
): number | null {
	let sum = 0;
	let count = 0;
	for (const v of values) {
		if (typeof v === "number" && Number.isFinite(v)) {
			sum += v;
			count += 1;
		}
	}
	return count > 0 ? sum / count : null;
}

function isOptionalFiniteNumber(
	value: number | null | undefined,
	requirePositive = false,
): boolean {
	if (value === undefined || value === null) return true;
	if (!Number.isFinite(value)) return false;
	return !requirePositive || value > 0;
}

/**
 * Pure causal resolver converting dated futures carry, perpetual funding rates,
 * and perpetual basis into calendar-time risk-neutral forward `F(T)` and drift.
 */
export function resolveCryptoCarryForwardAndDrift(args: {
	readonly spot: number;
	readonly rawTYears: number;
	readonly asOfMs: number;
	readonly carry: CryptoForwardCarrySnapshot;
	readonly config?: CryptoCarryAnchorConfig | undefined;
}): CryptoCarryResolutionResult {
	const cfg = args.config ?? {};
	const signalMode: CryptoCarrySignalMode = cfg.signalMode ?? "rn_blend";
	const driftBeta = cfg.driftBeta ?? 1;
	const maxAbsCarryAnn = cfg.maxAbsCarryAnn ?? DEFAULT_MAX_ABS_CARRY_ANN;
	const maxAbsDriftAnn = cfg.maxAbsDriftAnn ?? DEFAULT_MAX_ABS_DRIFT_ANN;
	const maxCarryAgeMs = cfg.maxCarryAgeMs ?? DEFAULT_MAX_CARRY_AGE_MS;

	if (
		!Number.isFinite(args.spot) ||
		args.spot <= 0 ||
		!Number.isFinite(args.rawTYears) ||
		args.rawTYears <= 0 ||
		!Number.isFinite(args.asOfMs)
	) {
		return { ok: false, reason: "invalid_state", detail: "invalid_carry_args" };
	}
	if (
		!Number.isFinite(driftBeta) ||
		!Number.isFinite(maxAbsCarryAnn) ||
		maxAbsCarryAnn <= 0 ||
		!Number.isFinite(maxAbsDriftAnn) ||
		maxAbsDriftAnn <= 0 ||
		!Number.isFinite(maxCarryAgeMs) ||
		maxCarryAgeMs < 0
	) {
		return {
			ok: false,
			reason: "invalid_params",
			detail: "invalid_carry_config",
		};
	}

	const tsCheck = validateCausalTimestamp(
		args.carry.observedAtMs,
		args.asOfMs,
		maxCarryAgeMs,
		"carry",
	);
	if (!tsCheck.ok) {
		return { ok: false, reason: tsCheck.reason, detail: tsCheck.detail };
	}

	if (
		!isOptionalFiniteNumber(args.carry.datedCarryAnn) ||
		!isOptionalFiniteNumber(args.carry.deribitFundingAnn) ||
		!isOptionalFiniteNumber(args.carry.binanceFundingAnn) ||
		!isOptionalFiniteNumber(args.carry.deribitPerpBasis) ||
		!isOptionalFiniteNumber(args.carry.binancePerpBasis) ||
		!isOptionalFiniteNumber(args.carry.indexPrice, true)
	) {
		return {
			ok: false,
			reason: "invalid_state",
			detail: "invalid_carry_snapshot_value",
		};
	}

	const datedCarryAnn =
		typeof args.carry.datedCarryAnn === "number"
			? clampSymmetric(args.carry.datedCarryAnn, maxAbsCarryAnn)
			: null;
	const deribitFundingAnn =
		typeof args.carry.deribitFundingAnn === "number"
			? args.carry.deribitFundingAnn
			: null;
	const binanceFundingAnn =
		typeof args.carry.binanceFundingAnn === "number"
			? args.carry.binanceFundingAnn
			: null;

	const fundingBlendRaw = meanOfFiniteOptional([
		binanceFundingAnn,
		deribitFundingAnn,
	]);
	const fundingBlendAnn =
		fundingBlendRaw !== null
			? clampSymmetric(fundingBlendRaw, maxAbsDriftAnn)
			: null;
	const rnCarryRaw = meanOfFiniteOptional([datedCarryAnn, fundingBlendAnn]);
	const rnCarryAnn =
		rnCarryRaw !== null ? clampSymmetric(rnCarryRaw, maxAbsCarryAnn) : 0;
	const perpBasisRaw = meanOfFiniteOptional([
		args.carry.binancePerpBasis,
		args.carry.deribitPerpBasis,
	]);
	const perpBasis =
		perpBasisRaw !== null
			? clampSymmetric(perpBasisRaw, DEFAULT_MAX_ABS_PERP_BASIS)
			: 0;

	const forwardRn =
		computeCarryAnchoredForward(
			args.spot,
			rnCarryAnn,
			args.rawTYears,
			DEFAULT_MAX_FORWARD_LOG_SHIFT,
		) ?? args.spot;

	let signalAnn: number;
	switch (signalMode) {
		case "rn_blend":
			signalAnn = rnCarryAnn;
			break;
		case "rn_dated":
			signalAnn = datedCarryAnn ?? rnCarryAnn;
			break;
		case "rn_funding":
			signalAnn = fundingBlendAnn ?? rnCarryAnn;
			break;
		case "perp_basis":
			signalAnn = clampSymmetric(perpBasis / args.rawTYears, maxAbsCarryAnn);
			break;
		case "funding_minus_dated":
			signalAnn = (fundingBlendAnn ?? 0) - (datedCarryAnn ?? 0);
			break;
	}
	const driftAnn = clampSymmetric(driftBeta * signalAnn, maxAbsDriftAnn);
	const anchoredForward =
		computeCarryAnchoredForward(
			args.spot,
			driftAnn,
			args.rawTYears,
			DEFAULT_MAX_FORWARD_LOG_SHIFT,
		) ?? args.spot;

	return {
		ok: true,
		rnCarryAnn,
		fundingBlendAnn,
		perpBasis,
		forwardRn,
		signalAnn,
		driftAnn,
		anchoredForward,
		observedAtMs: args.carry.observedAtMs,
	};
}

export interface CryptoFittedSviExpirySlice {
	readonly expiryMs: number;
	readonly forward: number;
	readonly observedAtMs: number;
	readonly tYears: number;
	readonly svi: SviSliceParams;
}

export interface CryptoRvSviEnsembleState {
	readonly direction: "above" | "below";
	readonly strike: number;
	readonly spot: number;
	readonly spotObservedAtMs: number;
	readonly forward?: number | null | undefined;
	readonly driftAnn?: number | null | undefined;
	readonly carry?: CryptoForwardCarrySnapshot | null | undefined;
	readonly hourlyRv: readonly HourlyRealizedVarianceBar[];
	readonly rvObservedAtMs: number;
	readonly sviSlices: readonly CryptoFittedSviExpirySlice[];
	readonly expiryAtMs: number;
	readonly asOfMs: number;
	readonly diurnalProfile?: DiurnalVarianceProfile | null | undefined;
	readonly inverted?: boolean | undefined;
}

export interface CryptoRvSviEnsembleParams extends CryptoDistributionParams {
	readonly rvWeight: number;
	readonly minCompletedRvHours: number;
	readonly singleSviMaxTimeRatio: number;
	readonly diurnalLookbackDays: number;
	readonly requireSvi: boolean;
	readonly sviVrpScale?: number | undefined;
	readonly totalVarScale?: number | undefined;
	readonly skewWeight?: number | undefined;
	readonly skewVrpBeta?: number | undefined;
	readonly carrySignalMode?: CryptoCarrySignalMode | undefined;
	readonly carryDriftBeta?: number | undefined;
	readonly maxCarryAgeMs?: number | undefined;
	readonly requireCarry?: boolean | undefined;
}

export const DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS: CryptoRvSviEnsembleParams =
	Object.freeze({
		...DEFAULT_CRYPTO_DISTRIBUTION_PARAMS,
		maxSigmaAgeMs: 1_800_000,
		maxSviAgeMs: 180_000,
		rvWeight: DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_WEIGHT,
		minCompletedRvHours: 13,
		singleSviMaxTimeRatio: 4.0,
		diurnalLookbackDays: 30,
		requireSvi: true,
	});

/**
 * Frozen opt-in forward-anchored + DEV VRP-shrunk ensemble params from
 * `story.5074` Slice 5 EU run `6bec0845` (clean risk-neutral V7 without V8
 * grid-bound `skewVrpBeta`). Live capital stays `BLOCK RELEASE`.
 */
export const CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS: CryptoRvSviEnsembleParams =
	Object.freeze({
		...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
		rvWeight: 0.1,
		sviVrpScale: 0.666,
		totalVarScale: 1.15,
		blendWeightT3: 0.4,
		skewWeight: 0,
		skewVrpBeta: 0,
		carrySignalMode: "rn_blend",
		carryDriftBeta: 1,
		maxCarryAgeMs: DEFAULT_MAX_CARRY_AGE_MS,
		requireCarry: true,
	});

/**
 * Frozen opt-in funding-carry drift + DEV VRP-shrunk ensemble params for
 * causal parity comparison against dated-futures risk-neutral carry.
 */
export const CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS: CryptoRvSviEnsembleParams =
	Object.freeze({
		...CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
		carrySignalMode: "rn_funding",
	});

function areEnsembleParamsValid(params: CryptoRvSviEnsembleParams): boolean {
	return (
		areParamsValid(params) &&
		Number.isFinite(params.rvWeight) &&
		params.rvWeight >= 0 &&
		params.rvWeight <= 1 &&
		Number.isFinite(params.minCompletedRvHours) &&
		params.minCompletedRvHours >= 10 &&
		Number.isFinite(params.singleSviMaxTimeRatio) &&
		params.singleSviMaxTimeRatio >= 1 &&
		Number.isFinite(params.diurnalLookbackDays) &&
		params.diurnalLookbackDays > 0 &&
		(params.sviVrpScale === undefined ||
			(Number.isFinite(params.sviVrpScale) && params.sviVrpScale > 0)) &&
		(params.totalVarScale === undefined ||
			(Number.isFinite(params.totalVarScale) && params.totalVarScale > 0)) &&
		(params.skewWeight === undefined ||
			(Number.isFinite(params.skewWeight) &&
				params.skewWeight >= 0 &&
				params.skewWeight <= 1)) &&
		(params.skewVrpBeta === undefined ||
			(Number.isFinite(params.skewVrpBeta) &&
				Math.abs(params.skewVrpBeta) <= 2)) &&
		(params.carryDriftBeta === undefined ||
			(Number.isFinite(params.carryDriftBeta) &&
				Math.abs(params.carryDriftBeta) <= 4)) &&
		(params.maxCarryAgeMs === undefined ||
			(Number.isFinite(params.maxCarryAgeMs) && params.maxCarryAgeMs >= 0))
	);
}

function scaleSviExpirySlice(
	slice: CryptoFittedSviExpirySlice,
	asOfMs: number,
	maxSviAgeMs: number,
):
	| { readonly ok: true; readonly value: CryptoSviSliceInput }
	| { readonly ok: false; readonly refusal: FairValueRefusal } {
	const tsCheck = validateCausalTimestamp(
		slice.observedAtMs,
		asOfMs,
		maxSviAgeMs,
		"svi",
	);
	if (!tsCheck.ok) {
		return {
			ok: false,
			refusal: fail(tsCheck.reason, tsCheck.detail, asOfMs) as FairValueRefusal,
		};
	}
	const tNow = (slice.expiryMs - asOfMs) / MS_PER_YEAR;
	if (
		!Number.isFinite(slice.forward) ||
		slice.forward <= 0 ||
		!Number.isFinite(slice.tYears) ||
		slice.tYears <= 0 ||
		!Number.isFinite(tNow) ||
		tNow <= 0
	) {
		return {
			ok: false,
			refusal: fail(
				"invalid_state",
				"invalid_svi_forward_or_time",
				asOfMs,
			) as FairValueRefusal,
		};
	}
	const scale =
		Math.abs(tNow - slice.tYears) <= 1e-15 ? 1 : tNow / slice.tYears;
	return {
		ok: true,
		value: {
			a: slice.svi.a * scale,
			b: slice.svi.b * scale,
			rho: slice.svi.rho,
			m: slice.svi.m,
			sigma: slice.svi.sigma,
			forward: slice.forward,
			tYears: tNow,
			observedAtMs: slice.observedAtMs,
		},
	};
}

function extractTotalVariance(est: {
	readonly diagnostics: Readonly<Record<string, unknown>>;
	readonly sigmaLogit: number | null;
}): number | null {
	const rawW = est.diagnostics.totalVariance;
	if (typeof rawW === "number" && Number.isFinite(rawW) && rawW > 0) {
		return rawW;
	}
	if (
		est.sigmaLogit !== null &&
		Number.isFinite(est.sigmaLogit) &&
		est.sigmaLogit > 0
	) {
		return est.sigmaLogit * est.sigmaLogit;
	}
	return null;
}

/**
 * Evaluate the causal `rv_svi_total_var_ensemble` digital-expiry probability
 * combining diurnal-weighted Binance hourly realized variance with bracketing
 * (or single upper diurnal-scaled) Deribit SVI Breeden-Litzenberger total variance.
 */
export function evaluateCryptoRvSviTotalVarEnsemble(
	state: CryptoRvSviEnsembleState,
	params: CryptoRvSviEnsembleParams = DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
): FairValueResult {
	if (!areEnsembleParamsValid(params)) {
		return fail(
			"invalid_params",
			"invalid_rv_svi_ensemble_params",
			state.asOfMs,
		);
	}
	if (!Number.isFinite(state.asOfMs) || !Number.isFinite(state.expiryAtMs)) {
		return fail("invalid_state", "invalid_clock_fields", state.asOfMs);
	}
	if (state.expiryAtMs <= state.asOfMs) {
		return fail("unsupported_contract", "at_or_past_expiry", state.asOfMs);
	}
	if (!Number.isFinite(state.spot) || state.spot <= 0) {
		return fail("invalid_state", "invalid_spot", state.asOfMs);
	}
	if (
		state.forward !== undefined &&
		state.forward !== null &&
		(!Number.isFinite(state.forward) || state.forward <= 0)
	) {
		return fail("invalid_state", "invalid_forward", state.asOfMs);
	}
	if (
		state.driftAnn !== undefined &&
		state.driftAnn !== null &&
		!Number.isFinite(state.driftAnn)
	) {
		return fail("invalid_state", "invalid_drift", state.asOfMs);
	}
	if (!Number.isFinite(state.strike) || state.strike <= 0) {
		return fail("invalid_state", "invalid_strike", state.asOfMs);
	}
	if (state.direction !== "above" && state.direction !== "below") {
		return fail("invalid_state", "invalid_direction", state.asOfMs);
	}

	const spotCheck = validateCausalTimestamp(
		state.spotObservedAtMs,
		state.asOfMs,
		params.maxSpotAgeMs,
		"spot",
	);
	if (!spotCheck.ok) {
		return fail(spotCheck.reason, spotCheck.detail, state.asOfMs);
	}
	const rvCheck = validateCausalTimestamp(
		state.rvObservedAtMs,
		state.asOfMs,
		params.maxSigmaAgeMs,
		"sigma",
	);
	if (!rvCheck.ok) {
		return fail(rvCheck.reason, rvCheck.detail, state.asOfMs);
	}

	const completed = state.hourlyRv
		.filter(
			(h) =>
				Number.isFinite(h.hourStartMs) &&
				Number.isFinite(h.rvSumSq) &&
				h.rvSumSq >= 0 &&
				h.hourStartMs + HOUR_MS <= state.asOfMs,
		)
		.sort((a, b) => a.hourStartMs - b.hourStartMs);
	if (completed.length < params.minCompletedRvHours) {
		return fail("insufficient_history", "insufficient_hourly_rv", state.asOfMs);
	}
	const slice7d = completed.slice(-168);
	const slice24h = slice7d.slice(-24);
	const sigma7d = computeRealizedVolFromHourlyRv(slice7d);
	const sigma24h = computeRealizedVolFromHourlyRv(slice24h);
	if (sigma7d === null || sigma24h === null) {
		return fail("insufficient_history", "invalid_realized_vol", state.asOfMs);
	}

	let diurnalProfile: DiurnalVarianceProfile;
	if (state.diurnalProfile !== undefined && state.diurnalProfile !== null) {
		diurnalProfile = state.diurnalProfile;
	} else {
		const windowStartMs = state.asOfMs - params.diurnalLookbackDays * DAY_MS;
		const maxDiurnalBars = Math.ceil(params.diurnalLookbackDays * 24) + 1;
		const samples: HourlyVarianceSample[] = [];
		for (const h of completed.slice(-maxDiurnalBars)) {
			if (h.hourStartMs < windowStartMs) continue;
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
		diurnalProfile = buildCausalDiurnalVarianceProfile(samples, state.asOfMs);
	}
	const diurnalMult = computeDiurnalVarianceMultiplier(
		state.asOfMs,
		state.expiryAtMs,
		diurnalProfile,
	);

	const sviVrpScale = params.sviVrpScale ?? 1;
	const totalVarScale = params.totalVarScale ?? 1;
	const skewWeight = params.skewWeight ?? 0;
	const skewVrpBeta = params.skewVrpBeta ?? 0;
	const rawTYears = (state.expiryAtMs - state.asOfMs) / MS_PER_YEAR;

	let carryRes: Extract<CryptoCarryResolutionResult, { ok: true }> | null =
		null;
	if (state.carry !== undefined && state.carry !== null) {
		const resolved = resolveCryptoCarryForwardAndDrift({
			spot: state.spot,
			rawTYears,
			asOfMs: state.asOfMs,
			carry: state.carry,
			config: {
				signalMode: params.carrySignalMode,
				driftBeta: params.carryDriftBeta,
				maxCarryAgeMs: params.maxCarryAgeMs,
			},
		});
		if (!resolved.ok) {
			return fail(resolved.reason, resolved.detail, state.asOfMs);
		}
		carryRes = resolved;
	} else if (params.requireCarry === true) {
		return fail(
			"insufficient_history",
			"carry_snapshot_unavailable",
			state.asOfMs,
		);
	}

	const useCarryAnchored =
		params.carrySignalMode !== undefined || params.carryDriftBeta !== undefined;
	const targetForward =
		state.forward !== undefined && state.forward !== null
			? state.forward
			: carryRes !== null
				? useCarryAnchored
					? carryRes.anchoredForward
					: carryRes.forwardRn
				: state.spot;
	const driftAnn = state.driftAnn ?? 0;
	const forwardAnchor =
		driftAnn !== 0
			? targetForward * Math.exp(driftAnn * rawTYears)
			: targetForward;
	if (!Number.isFinite(forwardAnchor) || forwardAnchor <= 0) {
		return fail("invalid_state", "invalid_forward_anchor", state.asOfMs);
	}

	const rvEst = evaluateCryptoDistributionFairValue(
		{
			contractKind: "digital_above",
			direction: state.direction,
			strike: state.strike,
			spot: state.spot,
			forward: targetForward,
			driftAnn: driftAnn !== 0 ? driftAnn : null,
			spotObservedAtMs: state.spotObservedAtMs,
			sigmaShortAnn: sigma24h,
			sigmaLongAnn: sigma7d,
			sigmaObservedAtMs: state.rvObservedAtMs,
			expiryAtMs: state.expiryAtMs,
			asOfMs: state.asOfMs,
			diurnalVarianceMultiplier: diurnalMult,
		},
		params,
	);
	if (!rvEst.ok) return rvEst;
	const rvW =
		rvEst.sigmaLogit !== null &&
		Number.isFinite(rvEst.sigmaLogit) &&
		rvEst.sigmaLogit > 0
			? rvEst.sigmaLogit * rvEst.sigmaLogit
			: null;
	if (rvW === null) {
		return fail("invalid_state", "invalid_rv_total_variance", state.asOfMs);
	}

	const futureSlices = state.sviSlices
		.filter((s) => Number.isFinite(s.expiryMs) && s.expiryMs > state.asOfMs)
		.sort((a, b) => a.expiryMs - b.expiryMs);
	const lowers = futureSlices.filter((s) => s.expiryMs <= state.expiryAtMs);
	const uppers = futureSlices.filter((s) => s.expiryMs >= state.expiryAtMs);
	const lower = lowers[lowers.length - 1] ?? null;
	const upper = uppers[0] ?? null;

	let sviW: number | null = null;
	let sviSlopeWp: number | null = null;
	let sviPath: "bracketed_interp" | "single_diurnal_scaled" | "rv_fallback" =
		"rv_fallback";
	let sviObservedAtMs: number | null = null;
	let lastSviRefusal: FairValueRefusal | null = null;

	if (lower && upper && lower.expiryMs < upper.expiryMs) {
		const scaledLower = scaleSviExpirySlice(
			lower,
			state.asOfMs,
			params.maxSviAgeMs,
		);
		const scaledUpper = scaleSviExpirySlice(
			upper,
			state.asOfMs,
			params.maxSviAgeMs,
		);
		if (!scaledLower.ok) {
			if (scaledLower.refusal.reason === "future_observation_leak") {
				return scaledLower.refusal;
			}
			lastSviRefusal = scaledLower.refusal;
		} else if (!scaledUpper.ok) {
			if (scaledUpper.refusal.reason === "future_observation_leak") {
				return scaledUpper.refusal;
			}
			lastSviRefusal = scaledUpper.refusal;
		} else {
			const alpha = computeDiurnalVarianceFraction(
				state.asOfMs,
				lower.expiryMs,
				state.expiryAtMs,
				upper.expiryMs,
				diurnalProfile,
			);
			const bEst = evaluateCryptoDistributionFairValue(
				{
					contractKind: "digital_above",
					direction: state.direction,
					strike: state.strike,
					spot: state.spot,
					spotObservedAtMs: state.spotObservedAtMs,
					sigmaShortAnn: sigma24h,
					sigmaLongAnn: sigma7d,
					sigmaObservedAtMs: state.rvObservedAtMs,
					expiryAtMs: state.expiryAtMs,
					asOfMs: state.asOfMs,
					sviBracketingSlices: {
						lower: scaledLower.value,
						upper: scaledUpper.value,
						varianceFraction: alpha,
						targetForward: forwardAnchor,
					},
				},
				params,
			);
			if (bEst.ok) {
				const extracted = extractTotalVariance(bEst);
				if (extracted !== null) {
					sviW = extracted;
					const rawSlope = bEst.diagnostics.sviSlopeWp;
					sviSlopeWp =
						typeof rawSlope === "number" && Number.isFinite(rawSlope)
							? rawSlope
							: null;
					sviPath = "bracketed_interp";
					sviObservedAtMs = Math.min(lower.observedAtMs, upper.observedAtMs);
				}
			} else {
				if (bEst.reason === "future_observation_leak") return bEst;
				lastSviRefusal = bEst;
			}
		}
	}

	if (sviW === null && upper) {
		const scaledUpper = scaleSviExpirySlice(
			upper,
			state.asOfMs,
			params.maxSviAgeMs,
		);
		if (!scaledUpper.ok) {
			if (scaledUpper.refusal.reason === "future_observation_leak") {
				return scaledUpper.refusal;
			}
			lastSviRefusal = scaledUpper.refusal;
		} else {
			const relDiurnal =
				computeDiurnalVarianceMultiplier(
					state.asOfMs,
					state.expiryAtMs,
					diurnalProfile,
				) /
				Math.max(
					1e-6,
					computeDiurnalVarianceMultiplier(
						state.asOfMs,
						upper.expiryMs,
						diurnalProfile,
					),
				);
			const sEst = evaluateCryptoDistributionFairValue(
				{
					contractKind: "digital_above",
					direction: state.direction,
					strike: state.strike,
					spot: state.spot,
					spotObservedAtMs: state.spotObservedAtMs,
					sigmaShortAnn: sigma24h,
					sigmaLongAnn: sigma7d,
					sigmaObservedAtMs: state.rvObservedAtMs,
					expiryAtMs: state.expiryAtMs,
					asOfMs: state.asOfMs,
					diurnalVarianceMultiplier: relDiurnal,
					sviSlice: {
						...scaledUpper.value,
						forward: forwardAnchor,
					},
				},
				{
					...params,
					maxSviTimeRatio: params.singleSviMaxTimeRatio,
				},
			);
			if (sEst.ok) {
				const extracted = extractTotalVariance(sEst);
				if (extracted !== null) {
					sviW = extracted;
					const rawSlope = sEst.diagnostics.sviSlopeWp;
					sviSlopeWp =
						typeof rawSlope === "number" && Number.isFinite(rawSlope)
							? rawSlope
							: null;
					sviPath = "single_diurnal_scaled";
					sviObservedAtMs = upper.observedAtMs;
				}
			} else {
				if (sEst.reason === "future_observation_leak") return sEst;
				lastSviRefusal = sEst;
			}
		}
	}

	if (sviW === null && params.requireSvi) {
		return fail(
			lastSviRefusal?.reason ?? "insufficient_history",
			lastSviRefusal?.detail ?? "svi_surface_unavailable",
			state.asOfMs,
		);
	}

	const scaledSviW = sviW !== null ? sviW * sviVrpScale : null;
	const baseWBlend =
		scaledSviW !== null && params.rvWeight < 1
			? blendTotalVariance(rvW, scaledSviW, params.rvWeight)
			: rvW;
	const wBlend = baseWBlend !== null ? baseWBlend * totalVarScale : null;
	if (wBlend === null || !Number.isFinite(wBlend) || wBlend <= 0) {
		return fail(
			"invalid_state",
			"invalid_blended_total_variance",
			state.asOfMs,
		);
	}
	const sigmaBlend = Math.sqrt(wBlend / rawTYears);
	if (!Number.isFinite(sigmaBlend) || sigmaBlend <= 0) {
		return fail(
			"invalid_state",
			"invalid_blended_total_variance",
			state.asOfMs,
		);
	}
	const skewVrpDriftAnn =
		skewVrpBeta !== 0 && sviSlopeWp !== null && sviW !== null
			? clampSymmetric(
					(-sviSlopeWp *
						Math.max(
							0,
							Math.sqrt(sviW / rawTYears) - Math.sqrt(rvW / rawTYears),
						)) /
						rawTYears,
					DEFAULT_MAX_ABS_CARRY_ANN,
				)
			: 0;
	const finalDriftAnn =
		skewVrpDriftAnn !== 0
			? clampSymmetric(
					driftAnn + skewVrpBeta * skewVrpDriftAnn,
					DEFAULT_MAX_ABS_DRIFT_ANN,
				)
			: driftAnn;
	const finalForwardAnchor =
		finalDriftAnn !== 0
			? targetForward * Math.exp(finalDriftAnn * rawTYears)
			: targetForward;
	if (!Number.isFinite(finalForwardAnchor) || finalForwardAnchor <= 0) {
		return fail("invalid_state", "invalid_forward_anchor", state.asOfMs);
	}
	const ensEst = evaluateCryptoDistributionFairValue(
		{
			contractKind: "digital_above",
			direction: state.direction,
			strike: state.strike,
			spot: state.spot,
			forward: targetForward,
			driftAnn: finalDriftAnn !== 0 ? finalDriftAnn : null,
			spotObservedAtMs: state.spotObservedAtMs,
			sigmaShortAnn: sigmaBlend,
			sigmaLongAnn: sigmaBlend,
			sigmaObservedAtMs: state.rvObservedAtMs,
			expiryAtMs: state.expiryAtMs,
			asOfMs: state.asOfMs,
			diurnalVarianceMultiplier: 1,
		},
		params,
	);
	if (!ensEst.ok) return ensEst;
	const uninvertedP =
		skewWeight > 0 && sviSlopeWp !== null && sviW !== null
			? applyBreedenLitzenbergerSkewAdjustment(
					ensEst.pStar,
					Math.log(state.strike / finalForwardAnchor),
					wBlend,
					sviSlopeWp * (1 - params.rvWeight) * sviVrpScale * totalVarScale,
					state.direction,
					skewWeight,
				)
			: ensEst.pStar;
	const inverted = state.inverted === true;
	const pStar = inverted ? 1 - uninvertedP : uninvertedP;
	let observedAtMs = Math.min(state.spotObservedAtMs, state.rvObservedAtMs);
	if (sviObservedAtMs !== null) {
		observedAtMs = Math.min(observedAtMs, sviObservedAtMs);
	}
	if (carryRes !== null) {
		observedAtMs = Math.min(observedAtMs, carryRes.observedAtMs);
	}
	return buildFairValueEstimate({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		pStar,
		uncertaintyProb: ensEst.uncertaintyProb,
		sigmaLogit: ensEst.sigmaLogit,
		observedAtMs,
		asOfMs: state.asOfMs,
		sourceId: "fair_value:crypto_rv_svi_total_var_ensemble",
		regime:
			sviPath === "rv_fallback"
				? "rv_svi_ensemble_rv_fallback"
				: "rv_svi_total_var_ensemble",
		diagnostics: {
			sviPath,
			rvWeight: params.rvWeight,
			rvW,
			sviW,
			wBlend,
			sigmaBlend,
			sigma24h,
			sigma7d,
			diurnalMult,
			rawTYears,
			inverted,
			sviVrpScale,
			totalVarScale,
			skewWeight,
			skewVrpBeta,
			skewVrpDriftAnn,
			sviSlopeWp,
			forwardAnchor: finalForwardAnchor,
			...(carryRes !== null
				? {
						carrySignalMode: params.carrySignalMode ?? "rn_blend",
						rnCarryAnn: carryRes.rnCarryAnn,
						carryDriftAnn: carryRes.driftAnn,
						fundingBlendAnn: carryRes.fundingBlendAnn,
						perpBasis: carryRes.perpBasis,
					}
				: {}),
		},
	});
}

export interface CryptoBarrierRvSviEnsembleState {
	readonly touchDir: "up" | "down";
	readonly barrier: number;
	readonly alreadyTouched?: boolean | undefined;
	readonly spot: number;
	readonly spotObservedAtMs: number;
	readonly hourlyRv: readonly HourlyRealizedVarianceBar[];
	readonly rvObservedAtMs: number;
	readonly sviSlices: readonly CryptoFittedSviExpirySlice[];
	readonly expiryAtMs: number;
	readonly asOfMs: number;
	readonly diurnalProfile?: DiurnalVarianceProfile | null | undefined;
	readonly driftAnn?: number | null | undefined;
	readonly carry?: CryptoForwardCarrySnapshot | null | undefined;
	readonly monitoringStepYears?: number | null | undefined;
	readonly inverted?: boolean | undefined;
}

export interface CryptoBarrierRvSviEnsembleParams
	extends CryptoDistributionParams {
	readonly rvWeight: number;
	readonly minCompletedRvHours: number;
	readonly singleSviMaxTimeRatio: number;
	readonly diurnalLookbackDays: number;
	readonly requireSvi: boolean;
	readonly sviVrpScale?: number | undefined;
	readonly totalVarScale?: number | undefined;
	readonly monitoringStepYears: number;
	readonly useCarryDrift?: boolean | undefined;
	readonly maxAbsDriftAnn?: number | undefined;
	readonly maxCarryAgeMs?: number | undefined;
	readonly requireCarry?: boolean | undefined;
}

export const DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS: CryptoBarrierRvSviEnsembleParams =
	Object.freeze({
		...DEFAULT_CRYPTO_DISTRIBUTION_PARAMS,
		maxSigmaAgeMs: 1_800_000,
		maxSviAgeMs: 180_000,
		rvWeight: 0.5,
		minCompletedRvHours: 13,
		singleSviMaxTimeRatio: 4.0,
		diurnalLookbackDays: 30,
		requireSvi: true,
		barrierVolScale: 1.0,
		monitoringStepYears: 1 / (365 * 1440),
		useCarryDrift: true,
		maxAbsDriftAnn: 0.5,
		maxCarryAgeMs: DEFAULT_MAX_CARRY_AGE_MS,
		requireCarry: false,
	});

function areBarrierEnsembleParamsValid(
	params: CryptoBarrierRvSviEnsembleParams,
): boolean {
	return (
		areParamsValid(params) &&
		Number.isFinite(params.rvWeight) &&
		params.rvWeight >= 0 &&
		params.rvWeight <= 1 &&
		Number.isFinite(params.minCompletedRvHours) &&
		params.minCompletedRvHours >= 10 &&
		Number.isFinite(params.singleSviMaxTimeRatio) &&
		params.singleSviMaxTimeRatio >= 1 &&
		Number.isFinite(params.diurnalLookbackDays) &&
		params.diurnalLookbackDays > 0 &&
		Number.isFinite(params.monitoringStepYears) &&
		params.monitoringStepYears >= 0 &&
		(params.sviVrpScale === undefined ||
			(Number.isFinite(params.sviVrpScale) && params.sviVrpScale > 0)) &&
		(params.totalVarScale === undefined ||
			(Number.isFinite(params.totalVarScale) && params.totalVarScale > 0)) &&
		(params.maxAbsDriftAnn === undefined ||
			(Number.isFinite(params.maxAbsDriftAnn) && params.maxAbsDriftAnn >= 0)) &&
		(params.maxCarryAgeMs === undefined ||
			(Number.isFinite(params.maxCarryAgeMs) && params.maxCarryAgeMs >= 0))
	);
}

/**
 * Evaluate the causal one-touch barrier RV+SVI ensemble using drifted
 * GBM + Student-t3 scale mixture with Broadie-Glasserman-Kou discrete
 * monitoring shift (`story.5074`, `spike.5050`).
 */
export function evaluateCryptoBarrierRvSviEnsemble(
	state: CryptoBarrierRvSviEnsembleState,
	params: CryptoBarrierRvSviEnsembleParams = DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
): FairValueResult {
	if (!areBarrierEnsembleParamsValid(params)) {
		return fail(
			"invalid_params",
			"invalid_barrier_ensemble_params",
			state.asOfMs,
		);
	}
	if (!Number.isFinite(state.asOfMs) || !Number.isFinite(state.expiryAtMs)) {
		return fail("invalid_state", "invalid_clock_fields", state.asOfMs);
	}
	if (!Number.isFinite(state.spot) || state.spot <= 0) {
		return fail("invalid_state", "invalid_spot", state.asOfMs);
	}
	if (!Number.isFinite(state.barrier) || state.barrier <= 0) {
		return fail("invalid_state", "invalid_barrier", state.asOfMs);
	}
	if (state.touchDir !== "up" && state.touchDir !== "down") {
		return fail("invalid_state", "invalid_touch_direction", state.asOfMs);
	}
	if (
		state.driftAnn !== undefined &&
		state.driftAnn !== null &&
		!Number.isFinite(state.driftAnn)
	) {
		return fail("invalid_state", "invalid_drift", state.asOfMs);
	}
	if (
		state.monitoringStepYears !== undefined &&
		state.monitoringStepYears !== null &&
		(!Number.isFinite(state.monitoringStepYears) ||
			state.monitoringStepYears < 0)
	) {
		return fail("invalid_state", "invalid_monitoring_step", state.asOfMs);
	}

	const spotCheck = validateCausalTimestamp(
		state.spotObservedAtMs,
		state.asOfMs,
		params.maxSpotAgeMs,
		"spot",
	);
	if (!spotCheck.ok) {
		return fail(spotCheck.reason, spotCheck.detail, state.asOfMs);
	}

	const inverted = state.inverted === true;
	const crossed =
		state.touchDir === "up"
			? state.spot >= state.barrier
			: state.spot <= state.barrier;
	if (state.alreadyTouched === true || crossed) {
		return buildFairValueEstimate({
			modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
			modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
			vertical: "crypto",
			pStar: inverted ? 0 : 1,
			uncertaintyProb: 0,
			sigmaLogit: null,
			observedAtMs: state.spotObservedAtMs,
			asOfMs: state.asOfMs,
			sourceId: "fair_value:crypto_barrier_drifted_sv_t3_bgk",
			regime: "barrier_already_touched",
			diagnostics: {
				contractKind: "one_touch_barrier",
				alreadyTouchedFlag: state.alreadyTouched === true,
				spotCrossedBarrier: crossed,
				inverted,
				issuedAtMs: state.asOfMs,
				spotObservedAtMs: state.spotObservedAtMs,
			},
		});
	}

	if (state.expiryAtMs <= state.asOfMs) {
		return fail("unsupported_contract", "at_or_past_expiry", state.asOfMs);
	}
	const rvCheck = validateCausalTimestamp(
		state.rvObservedAtMs,
		state.asOfMs,
		params.maxSigmaAgeMs,
		"sigma",
	);
	if (!rvCheck.ok) {
		return fail(rvCheck.reason, rvCheck.detail, state.asOfMs);
	}

	const rawTYears = (state.expiryAtMs - state.asOfMs) / MS_PER_YEAR;
	const maxAbsDriftAnn = params.maxAbsDriftAnn ?? 0.5;
	let carryRes: Extract<CryptoCarryResolutionResult, { ok: true }> | null =
		null;
	if (state.carry !== undefined && state.carry !== null) {
		const resolved = resolveCryptoCarryForwardAndDrift({
			spot: state.spot,
			rawTYears,
			asOfMs: state.asOfMs,
			carry: state.carry,
			config: {
				signalMode: "rn_blend",
				driftBeta: 1,
				maxAbsCarryAnn: Math.max(EPS, maxAbsDriftAnn),
				maxAbsDriftAnn: Math.max(EPS, maxAbsDriftAnn),
				maxCarryAgeMs: params.maxCarryAgeMs,
			},
		});
		if (!resolved.ok) {
			return fail(resolved.reason, resolved.detail, state.asOfMs);
		}
		carryRes = resolved;
	} else if (params.requireCarry === true) {
		return fail(
			"insufficient_history",
			"carry_snapshot_unavailable",
			state.asOfMs,
		);
	}

	const completed = state.hourlyRv
		.filter(
			(h) =>
				Number.isFinite(h.hourStartMs) &&
				Number.isFinite(h.rvSumSq) &&
				h.rvSumSq >= 0 &&
				h.hourStartMs + HOUR_MS <= state.asOfMs,
		)
		.sort((a, b) => a.hourStartMs - b.hourStartMs);
	if (completed.length < params.minCompletedRvHours) {
		return fail("insufficient_history", "insufficient_hourly_rv", state.asOfMs);
	}
	const slice7d = completed.slice(-168);
	const slice24h = slice7d.slice(-24);
	const sigma7d = computeRealizedVolFromHourlyRv(slice7d);
	const sigma24h = computeRealizedVolFromHourlyRv(slice24h);
	if (sigma7d === null || sigma24h === null) {
		return fail("insufficient_history", "invalid_realized_vol", state.asOfMs);
	}

	let diurnalProfile: DiurnalVarianceProfile;
	if (state.diurnalProfile !== undefined && state.diurnalProfile !== null) {
		diurnalProfile = state.diurnalProfile;
	} else {
		const windowStartMs = state.asOfMs - params.diurnalLookbackDays * DAY_MS;
		const maxDiurnalBars = Math.ceil(params.diurnalLookbackDays * 24) + 1;
		const samples: HourlyVarianceSample[] = [];
		for (const h of completed.slice(-maxDiurnalBars)) {
			if (h.hourStartMs < windowStartMs) continue;
			samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
		}
		diurnalProfile = buildCausalDiurnalVarianceProfile(samples, state.asOfMs);
	}
	const diurnalMult = computeDiurnalVarianceMultiplier(
		state.asOfMs,
		state.expiryAtMs,
		diurnalProfile,
	);
	const rvSigmaEff = Math.sqrt(
		params.shortVolWeight * sigma24h * sigma24h +
			(1 - params.shortVolWeight) * sigma7d * sigma7d,
	);
	const rvW = rvSigmaEff * rvSigmaEff * rawTYears * diurnalMult;
	if (!Number.isFinite(rvW) || rvW <= 0) {
		return fail("invalid_state", "invalid_rv_total_variance", state.asOfMs);
	}

	const futureSlices = state.sviSlices
		.filter((s) => Number.isFinite(s.expiryMs) && s.expiryMs > state.asOfMs)
		.sort((a, b) => a.expiryMs - b.expiryMs);
	const lowers = futureSlices.filter((s) => s.expiryMs <= state.expiryAtMs);
	const uppers = futureSlices.filter((s) => s.expiryMs >= state.expiryAtMs);
	const lower = lowers[lowers.length - 1] ?? null;
	const upper = uppers[0] ?? null;

	const targetForward = carryRes !== null ? carryRes.forwardRn : state.spot;
	let sviW: number | null = null;
	let sviPath: "bracketed_interp" | "single_diurnal_scaled" | "rv_fallback" =
		"rv_fallback";
	let sviObservedAtMs: number | null = null;
	let lastSviRefusal: FairValueRefusal | null = null;

	if (lower && upper && lower.expiryMs < upper.expiryMs) {
		const scaledLower = scaleSviExpirySlice(
			lower,
			state.asOfMs,
			params.maxSviAgeMs,
		);
		const scaledUpper = scaleSviExpirySlice(
			upper,
			state.asOfMs,
			params.maxSviAgeMs,
		);
		if (!scaledLower.ok) {
			if (scaledLower.refusal.reason === "future_observation_leak") {
				return scaledLower.refusal;
			}
			lastSviRefusal = scaledLower.refusal;
		} else if (!scaledUpper.ok) {
			if (scaledUpper.refusal.reason === "future_observation_leak") {
				return scaledUpper.refusal;
			}
			lastSviRefusal = scaledUpper.refusal;
		} else {
			const alpha = computeDiurnalVarianceFraction(
				state.asOfMs,
				lower.expiryMs,
				state.expiryAtMs,
				upper.expiryMs,
				diurnalProfile,
			);
			const bEst = evaluateCryptoDistributionFairValue(
				{
					contractKind: "one_touch_barrier",
					touchDir: state.touchDir,
					barrier: state.barrier,
					alreadyTouched: false,
					spot: state.spot,
					spotObservedAtMs: state.spotObservedAtMs,
					sigmaShortAnn: sigma24h,
					sigmaLongAnn: sigma7d,
					sigmaObservedAtMs: state.rvObservedAtMs,
					expiryAtMs: state.expiryAtMs,
					asOfMs: state.asOfMs,
					barrierPricingMode: "reflection",
					sviBracketingSlices: {
						lower: scaledLower.value,
						upper: scaledUpper.value,
						varianceFraction: alpha,
						targetForward,
					},
				},
				{ ...params, barrierVolScale: 1 },
			);
			if (bEst.ok) {
				const extracted = extractTotalVariance(bEst);
				if (extracted !== null) {
					sviW = extracted;
					sviPath = "bracketed_interp";
					sviObservedAtMs = Math.min(lower.observedAtMs, upper.observedAtMs);
				}
			} else {
				if (bEst.reason === "future_observation_leak") return bEst;
				lastSviRefusal = bEst;
			}
		}
	}

	if (sviW === null && upper) {
		const scaledUpper = scaleSviExpirySlice(
			upper,
			state.asOfMs,
			params.maxSviAgeMs,
		);
		if (!scaledUpper.ok) {
			if (scaledUpper.refusal.reason === "future_observation_leak") {
				return scaledUpper.refusal;
			}
			lastSviRefusal = scaledUpper.refusal;
		} else {
			const relDiurnal =
				computeDiurnalVarianceMultiplier(
					state.asOfMs,
					state.expiryAtMs,
					diurnalProfile,
				) /
				Math.max(
					1e-6,
					computeDiurnalVarianceMultiplier(
						state.asOfMs,
						upper.expiryMs,
						diurnalProfile,
					),
				);
			const sEst = evaluateCryptoDistributionFairValue(
				{
					contractKind: "one_touch_barrier",
					touchDir: state.touchDir,
					barrier: state.barrier,
					alreadyTouched: false,
					spot: state.spot,
					spotObservedAtMs: state.spotObservedAtMs,
					sigmaShortAnn: sigma24h,
					sigmaLongAnn: sigma7d,
					sigmaObservedAtMs: state.rvObservedAtMs,
					expiryAtMs: state.expiryAtMs,
					asOfMs: state.asOfMs,
					diurnalVarianceMultiplier: relDiurnal,
					barrierPricingMode: "reflection",
					sviSlice: {
						...scaledUpper.value,
						forward: targetForward,
					},
				},
				{
					...params,
					barrierVolScale: 1,
					maxSviTimeRatio: params.singleSviMaxTimeRatio,
				},
			);
			if (sEst.ok) {
				const extracted = extractTotalVariance(sEst);
				if (extracted !== null) {
					sviW = extracted;
					sviPath = "single_diurnal_scaled";
					sviObservedAtMs = upper.observedAtMs;
				}
			} else {
				if (sEst.reason === "future_observation_leak") return sEst;
				lastSviRefusal = sEst;
			}
		}
	}

	if (sviW === null && params.requireSvi) {
		return fail(
			lastSviRefusal?.reason ?? "insufficient_history",
			lastSviRefusal?.detail ?? "svi_surface_unavailable",
			state.asOfMs,
		);
	}

	const sviVrpScale = params.sviVrpScale ?? 1;
	const totalVarScale = params.totalVarScale ?? 1;
	const scaledSviW = sviW !== null ? sviW * sviVrpScale : null;
	const baseWBlend =
		scaledSviW !== null && params.rvWeight < 1
			? blendTotalVariance(rvW, scaledSviW, params.rvWeight)
			: rvW;
	const wBlend = baseWBlend !== null ? baseWBlend * totalVarScale : null;
	if (wBlend === null || !Number.isFinite(wBlend) || wBlend <= 0) {
		return fail(
			"invalid_state",
			"invalid_blended_total_variance",
			state.asOfMs,
		);
	}
	const sigmaBlend = Math.sqrt(wBlend / rawTYears);
	if (!Number.isFinite(sigmaBlend) || sigmaBlend <= 0) {
		return fail(
			"invalid_state",
			"invalid_blended_total_variance",
			state.asOfMs,
		);
	}
	const driftAnn =
		state.driftAnn !== undefined && state.driftAnn !== null
			? clampSymmetric(state.driftAnn, maxAbsDriftAnn)
			: params.useCarryDrift !== false && carryRes !== null
				? clampSymmetric(carryRes.rnCarryAnn, maxAbsDriftAnn)
				: 0;
	const monitoringStepYears =
		state.monitoringStepYears !== undefined &&
		state.monitoringStepYears !== null
			? state.monitoringStepYears
			: params.monitoringStepYears;
	const barrierVolScale = params.barrierVolScale ?? 1;

	const ensEst = evaluateCryptoDistributionFairValue(
		{
			contractKind: "one_touch_barrier",
			touchDir: state.touchDir,
			barrier: state.barrier,
			alreadyTouched: false,
			spot: state.spot,
			spotObservedAtMs: state.spotObservedAtMs,
			sigmaShortAnn: sigmaBlend,
			sigmaLongAnn: sigmaBlend,
			sigmaObservedAtMs: state.rvObservedAtMs,
			expiryAtMs: state.expiryAtMs,
			asOfMs: state.asOfMs,
			diurnalVarianceMultiplier: 1,
			driftAnn,
			monitoringStepYears,
			barrierPricingMode: "drifted_sv_t3_bgk",
		},
		{
			...params,
			barrierVolScale,
		},
	);
	if (!ensEst.ok) return ensEst;
	const pStar = inverted ? 1 - ensEst.pStar : ensEst.pStar;
	let observedAtMs = Math.min(state.spotObservedAtMs, state.rvObservedAtMs);
	if (sviObservedAtMs !== null) {
		observedAtMs = Math.min(observedAtMs, sviObservedAtMs);
	}
	if (carryRes !== null) {
		observedAtMs = Math.min(observedAtMs, carryRes.observedAtMs);
	}
	return buildFairValueEstimate({
		modelId: CRYPTO_DISTRIBUTION_MODEL_ID,
		modelSemver: CRYPTO_DISTRIBUTION_MODEL_SEMVER,
		vertical: "crypto",
		pStar,
		uncertaintyProb: ensEst.uncertaintyProb,
		sigmaLogit: ensEst.sigmaLogit,
		observedAtMs,
		asOfMs: state.asOfMs,
		sourceId: "fair_value:crypto_barrier_drifted_sv_t3_bgk",
		regime:
			sviPath === "rv_fallback"
				? "barrier_drifted_sv_t3_bgk_rv_fallback"
				: "barrier_drifted_sv_t3_bgk_ensemble",
		diagnostics: {
			contractKind: "one_touch_barrier",
			sviPath,
			rvWeight: params.rvWeight,
			rvW,
			sviW,
			wBlend,
			sigmaBlend,
			sigma24h,
			sigma7d,
			diurnalMult,
			rawTYears,
			sviVrpScale,
			totalVarScale,
			barrierVolScale,
			driftAnn,
			monitoringStepYears,
			inverted,
			...(carryRes !== null
				? {
						rnCarryAnn: carryRes.rnCarryAnn,
						fundingBlendAnn: carryRes.fundingBlendAnn,
						perpBasis: carryRes.perpBasis,
					}
				: {}),
		},
	});
}

export interface CryptoRvSviEnsembleSurfaceSliceInput {
	readonly expiryMs: number;
	readonly forward: number;
	readonly observedAtMs: number;
	readonly points: readonly {
		readonly strike: number;
		readonly iv: number;
	}[];
}

export interface CryptoRvSviSurfaceCache {
	readonly receiptAtMs: number;
	readonly slices: readonly CryptoFittedSviExpirySlice[];
}

export interface CryptoRvSviRvCache {
	readonly asOfMs: number;
	readonly hourlyRv: readonly HourlyRealizedVarianceBar[];
	readonly diurnalProfile: DiurnalVarianceProfile;
}

export interface CryptoRvSviEnsembleEvaluator {
	prepareSurface(
		slices: readonly CryptoRvSviEnsembleSurfaceSliceInput[],
		receiptAtMs: number,
	): CryptoRvSviSurfaceCache | null;
	prepareRv(
		klines: readonly CryptoKlineBar[],
		asOfMs: number,
	): CryptoRvSviRvCache | null;
	evaluate(args: {
		readonly strike: number;
		readonly direction: "above" | "below";
		readonly inverted: boolean;
		readonly expiryAtMs: number;
		readonly spot: number;
		readonly spotObservedAtMs: number;
		readonly rvCache: CryptoRvSviRvCache;
		readonly rvObservedAtMs: number;
		readonly sviCache: CryptoRvSviSurfaceCache;
		readonly asOfMs: number;
		readonly maxSpotAgeMs: number;
		readonly maxRvAgeMs: number;
		readonly maxSviAgeMs: number;
		readonly forward?: number | null | undefined;
		readonly driftAnn?: number | null | undefined;
		readonly carry?: CryptoForwardCarrySnapshot | null | undefined;
		readonly maxCarryAgeMs?: number | undefined;
		readonly carrySignalMode?: CryptoCarrySignalMode | undefined;
		readonly carryDriftBeta?: number | undefined;
		readonly requireCarry?: boolean | undefined;
	}): number | null;
	evaluateBarrier(args: {
		readonly barrier: number;
		readonly touchDir: "up" | "down";
		readonly alreadyTouched?: boolean | undefined;
		readonly inverted: boolean;
		readonly expiryAtMs: number;
		readonly spot: number;
		readonly spotObservedAtMs: number;
		readonly rvCache: CryptoRvSviRvCache;
		readonly rvObservedAtMs: number;
		readonly sviCache: CryptoRvSviSurfaceCache;
		readonly asOfMs: number;
		readonly maxSpotAgeMs: number;
		readonly maxRvAgeMs: number;
		readonly maxSviAgeMs: number;
		readonly driftAnn?: number | null | undefined;
		readonly carry?: CryptoForwardCarrySnapshot | null | undefined;
		readonly maxCarryAgeMs?: number | undefined;
		readonly monitoringStepYears?: number | null | undefined;
		readonly barrierVolScale?: number | undefined;
		readonly requireSvi?: boolean | undefined;
		readonly requireCarry?: boolean | undefined;
	}): number | null;
}

/**
 * Build a pure, stateless `rv_svi_total_var_ensemble` + barrier evaluator
 * suitable for DI injection from `bootstrap/container.ts` into market-data
 * adapters without creating any adapter -> feature runtime import.
 */
export function createCryptoRvSviEnsembleEvaluator(
	paramsOverride: Partial<CryptoRvSviEnsembleParams> = {},
	barrierParamsOverride: Partial<CryptoBarrierRvSviEnsembleParams> = {},
): CryptoRvSviEnsembleEvaluator {
	const baseParams: CryptoRvSviEnsembleParams = Object.freeze({
		...DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_PARAMS,
		...paramsOverride,
	});
	const baseBarrierParams: CryptoBarrierRvSviEnsembleParams = Object.freeze({
		...DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
		...barrierParamsOverride,
	});
	return {
		prepareSurface(slices, receiptAtMs) {
			if (!Number.isFinite(receiptAtMs) || slices.length === 0) return null;
			const fitted: CryptoFittedSviExpirySlice[] = [];
			for (const slice of slices) {
				if (
					!Number.isFinite(slice.expiryMs) ||
					slice.expiryMs <= receiptAtMs + 30 * 60_000 ||
					!Number.isFinite(slice.forward) ||
					slice.forward <= 0 ||
					!Number.isFinite(slice.observedAtMs)
				) {
					continue;
				}
				const tYears = (slice.expiryMs - receiptAtMs) / MS_PER_YEAR;
				if (!Number.isFinite(tYears) || tYears <= 0) continue;
				const pts: SviFitPoint[] = [];
				for (const pt of slice.points) {
					if (
						!Number.isFinite(pt.strike) ||
						pt.strike <= 0 ||
						!Number.isFinite(pt.iv) ||
						pt.iv <= 0.05 ||
						pt.iv >= 3.5
					) {
						continue;
					}
					const k = Math.log(pt.strike / slice.forward);
					if (!Number.isFinite(k) || Math.abs(k) > 0.6) continue;
					pts.push({ k, w: pt.iv * pt.iv * tYears });
				}
				if (pts.length < 5) continue;
				const fit = fitRawSviSlice(pts, tYears);
				if (!fit) continue;
				fitted.push({
					expiryMs: slice.expiryMs,
					forward: slice.forward,
					observedAtMs: Math.min(receiptAtMs, slice.observedAtMs),
					tYears,
					svi: fit.params,
				});
			}
			if (fitted.length === 0) return null;
			fitted.sort((a, b) => a.expiryMs - b.expiryMs);
			return { receiptAtMs, slices: fitted };
		},
		prepareRv(klines, asOfMs) {
			if (!Number.isFinite(asOfMs) || klines.length < 2) return null;
			const hourlyRv = aggregateKlinesToHourlyRv(klines).filter(
				(h) => h.hourStartMs + HOUR_MS <= asOfMs,
			);
			if (hourlyRv.length < baseParams.minCompletedRvHours) return null;
			const slice7d = hourlyRv.slice(-168);
			const slice24h = slice7d.slice(-24);
			if (
				computeRealizedVolFromHourlyRv(slice7d) === null ||
				computeRealizedVolFromHourlyRv(slice24h) === null
			) {
				return null;
			}
			const windowStartMs = asOfMs - baseParams.diurnalLookbackDays * DAY_MS;
			const maxDiurnalBars = Math.ceil(baseParams.diurnalLookbackDays * 24) + 1;
			const samples: HourlyVarianceSample[] = [];
			for (const h of hourlyRv.slice(-maxDiurnalBars)) {
				if (h.hourStartMs < windowStartMs) continue;
				samples.push({ hourStartMs: h.hourStartMs, variance: h.rvSumSq });
			}
			const diurnalProfile = buildCausalDiurnalVarianceProfile(samples, asOfMs);
			return { asOfMs, hourlyRv, diurnalProfile };
		},
		evaluate(args) {
			const sameHour =
				Number.isFinite(args.asOfMs) &&
				Number.isFinite(args.rvCache.asOfMs) &&
				Math.floor(args.asOfMs / HOUR_MS) ===
					Math.floor(args.rvCache.asOfMs / HOUR_MS);
			const res = evaluateCryptoRvSviTotalVarEnsemble(
				{
					direction: args.direction,
					strike: args.strike,
					spot: args.spot,
					spotObservedAtMs: args.spotObservedAtMs,
					...(args.forward !== undefined ? { forward: args.forward } : {}),
					...(args.driftAnn !== undefined ? { driftAnn: args.driftAnn } : {}),
					...(args.carry !== undefined ? { carry: args.carry } : {}),
					hourlyRv: args.rvCache.hourlyRv,
					rvObservedAtMs: args.rvObservedAtMs,
					sviSlices: args.sviCache.slices,
					expiryAtMs: args.expiryAtMs,
					asOfMs: args.asOfMs,
					diurnalProfile: sameHour ? args.rvCache.diurnalProfile : undefined,
					inverted: args.inverted,
				},
				{
					...baseParams,
					maxSpotAgeMs: args.maxSpotAgeMs,
					maxSigmaAgeMs: args.maxRvAgeMs,
					maxSviAgeMs: args.maxSviAgeMs,
					...(args.maxCarryAgeMs !== undefined
						? { maxCarryAgeMs: args.maxCarryAgeMs }
						: {}),
					...(args.carrySignalMode !== undefined
						? { carrySignalMode: args.carrySignalMode }
						: {}),
					...(args.carryDriftBeta !== undefined
						? { carryDriftBeta: args.carryDriftBeta }
						: {}),
					...(args.requireCarry !== undefined
						? { requireCarry: args.requireCarry }
						: {}),
				},
			);
			const fact = toExternalFairFact(res);
			return fact?.pStar ?? null;
		},
		evaluateBarrier(args) {
			const sameHour =
				Number.isFinite(args.asOfMs) &&
				Number.isFinite(args.rvCache.asOfMs) &&
				Math.floor(args.asOfMs / HOUR_MS) ===
					Math.floor(args.rvCache.asOfMs / HOUR_MS);
			const res = evaluateCryptoBarrierRvSviEnsemble(
				{
					touchDir: args.touchDir,
					barrier: args.barrier,
					...(args.alreadyTouched !== undefined
						? { alreadyTouched: args.alreadyTouched }
						: {}),
					spot: args.spot,
					spotObservedAtMs: args.spotObservedAtMs,
					hourlyRv: args.rvCache.hourlyRv,
					rvObservedAtMs: args.rvObservedAtMs,
					sviSlices: args.sviCache.slices,
					expiryAtMs: args.expiryAtMs,
					asOfMs: args.asOfMs,
					diurnalProfile: sameHour ? args.rvCache.diurnalProfile : undefined,
					...(args.driftAnn !== undefined ? { driftAnn: args.driftAnn } : {}),
					...(args.carry !== undefined ? { carry: args.carry } : {}),
					...(args.monitoringStepYears !== undefined
						? { monitoringStepYears: args.monitoringStepYears }
						: {}),
					inverted: args.inverted,
				},
				{
					...baseBarrierParams,
					maxSpotAgeMs: args.maxSpotAgeMs,
					maxSigmaAgeMs: args.maxRvAgeMs,
					maxSviAgeMs: args.maxSviAgeMs,
					...(args.maxCarryAgeMs !== undefined
						? { maxCarryAgeMs: args.maxCarryAgeMs }
						: {}),
					...(args.barrierVolScale !== undefined
						? { barrierVolScale: args.barrierVolScale }
						: {}),
					...(args.requireSvi !== undefined
						? { requireSvi: args.requireSvi }
						: {}),
					...(args.requireCarry !== undefined
						? { requireCarry: args.requireCarry }
						: {}),
				},
			);
			const fact = toExternalFairFact(res);
			return fact?.pStar ?? null;
		},
	};
}
