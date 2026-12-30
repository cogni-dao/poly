// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/fair-value/math`
 * Purpose: Pure closed-form probability, distribution, SVI Breeden-Litzenberger,
 *   Gatheral-Jacquier Durrleman butterfly-free guard, and power-law devigging math.
 * Scope: Zero I/O, zero `node:*`, zero clocks, zero randomness, zero external imports.
 * References:
 *   - Abramowitz & Stegun (1964) 26.2.17 (`normCdf`)
 *   - Acklam (2003) rational inverse normal approximation (`normInv`)
 *   - Lee (2004) moment formula & Gatheral-Jacquier (2014) Corollary 4.1 (`b*(1+|rho|) <= 2`)
 *   - Gatheral (2004) raw SVI & Breeden-Litzenberger (1978) digital extraction
 * Side-effects: none.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/fair-value-models
 * @public
 */

export const EPS = 1e-9;
export const SVI_STENCIL_STEP = 0.01;

const INV_SQRT_2PI = 0.3989422804014327;
const LOG_2PI = Math.log(2 * Math.PI);

export interface SviSliceParams {
	readonly a: number;
	readonly b: number;
	readonly rho: number;
	readonly m: number;
	readonly sigma: number;
}

export type SviDigitalResult =
	| {
			readonly ok: true;
			readonly prob: number;
			readonly totalVariance: number;
			readonly slopeWp: number;
			readonly durrlemanG: number;
			readonly wingMomentSlope: number;
	  }
	| {
			readonly ok: false;
			readonly detail: string;
	  };

export function clampProb(value: number, min = 0, max = 1): number {
	if (!Number.isFinite(value)) return 0.5;
	const clamped = Math.min(max, Math.max(min, value));
	return clamped === 0 ? 0 : clamped;
}

export function logit(p: number, clipEps = 1e-6): number {
	const safeEps = Math.min(0.49, Math.max(1e-12, clipEps));
	const clipped = clampProb(p, safeEps, 1 - safeEps);
	return Math.log(clipped / (1 - clipped));
}

export function sigmoid(x: number): number {
	if (Number.isNaN(x)) return Number.NaN;
	if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
	if (x >= 0) {
		const e = Math.exp(-x);
		return 1 / (1 + e);
	}
	const e = Math.exp(x);
	return e / (1 + e);
}

/**
 * Blend two probabilities in log-odds space: `sigmoid(temperature * (w*logit(pA) + (1-w)*logit(pB)))`.
 * Propagates `NaN` on any `NaN` input; clamps `weightA` to `[0, 1]` and defaults non-finite
 * `weightA` to `0.5` and non-finite/non-positive `temperature` to `1`.
 */
export function blendLogOddsProbs(
	probA: number,
	probB: number,
	weightA: number,
	temperature = 1,
	clipEps = 1e-6,
): number {
	if (
		Number.isNaN(probA) ||
		Number.isNaN(probB) ||
		Number.isNaN(weightA) ||
		Number.isNaN(temperature) ||
		Number.isNaN(clipEps)
	) {
		return Number.NaN;
	}
	const w = Number.isFinite(weightA) ? Math.min(1, Math.max(0, weightA)) : 0.5;
	const temp =
		Number.isFinite(temperature) && temperature > 0 ? temperature : 1;
	const z =
		temp * (w * logit(probA, clipEps) + (1 - w) * logit(probB, clipEps));
	return clampProb(sigmoid(z));
}

/**
 * Convex combination of two strictly positive total variances:
 * `weightA * varianceA + (1 - weightA) * varianceB`. Returns `null` on invalid inputs.
 */
export function blendTotalVariance(
	varianceA: number,
	varianceB: number,
	weightA: number,
): number | null {
	if (
		!Number.isFinite(varianceA) ||
		!Number.isFinite(varianceB) ||
		!Number.isFinite(weightA) ||
		varianceA <= 0 ||
		varianceB <= 0 ||
		weightA < 0 ||
		weightA > 1
	) {
		return null;
	}
	return weightA * varianceA + (1 - weightA) * varianceB;
}

/** Standard normal PDF. */
export function normPdf(x: number): number {
	if (Number.isNaN(x)) return Number.NaN;
	if (!Number.isFinite(x)) return 0;
	return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/** Standard normal CDF (Abramowitz & Stegun 26.2.17, max abs error < 7.5e-8). */
export function normCdf(x: number): number {
	if (Number.isNaN(x)) return Number.NaN;
	if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
	const t = 1 / (1 + 0.2316419 * Math.abs(x));
	const d = INV_SQRT_2PI * Math.exp(-0.5 * x * x);
	const p =
		d *
		t *
		(0.31938153 +
			t *
				(-0.356563782 +
					t * (1.781477937 + t * (-1.821255978 + 1.330274429 * t))));
	return x >= 0 ? 1 - p : p;
}

/** Inverse standard normal CDF (Acklam rational approximation, max error < 1.15e-9). */
export function normInv(p: number): number {
	if (Number.isNaN(p)) return Number.NaN;
	if (p <= 0) return Number.NEGATIVE_INFINITY;
	if (p >= 1) return Number.POSITIVE_INFINITY;
	const a = [
		-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269,
		-30.66479806614716, 2.506628277459239,
	] as const;
	const b = [
		-54.47609879822406, 161.5858368580409, -155.6989798598866,
		66.80131188771972, -13.28068155288572,
	] as const;
	const c = [
		-0.007784894002430293, -0.3223964580411365, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	] as const;
	const d = [
		0.007784695709041462, 0.3224671290700398, 2.445134137142996,
		3.754408661907416,
	] as const;
	const pLow = 0.02425;
	if (p < pLow) {
		const q = Math.sqrt(-2 * Math.log(p));
		return (
			(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
			((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
		);
	}
	if (p > 1 - pLow) {
		return -normInv(1 - p);
	}
	const q = p - 0.5;
	const r = q * q;
	return (
		((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) *
			q) /
		(((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
	);
}

/** Unit-variance Student-t (nu=3) CDF evaluated at standardized z. */
export function studentT3Cdf(z: number): number {
	if (Number.isNaN(z)) return Number.NaN;
	if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
	return 0.5 + (1 / Math.PI) * (z / (1 + z * z) + Math.atan(z));
}

/** Digital probability P(S_T > K) or P(S_T < K) with optional annualized drift `driftAnn`. */
export function digitalAboveProb(
	spot: number,
	strike: number,
	sigmaAnn: number,
	tYears: number,
	direction: "above" | "below",
	useT3 = false,
	driftAnn = 0,
): number {
	if (
		!Number.isFinite(spot) ||
		!Number.isFinite(strike) ||
		!Number.isFinite(sigmaAnn) ||
		!Number.isFinite(tYears) ||
		!Number.isFinite(driftAnn) ||
		spot <= 0 ||
		strike <= 0 ||
		sigmaAnn <= 0 ||
		tYears <= 0
	) {
		return 0.5;
	}
	const vt = sigmaAnn * Math.sqrt(tYears);
	const driftTerm =
		driftAnn === 0
			? -0.5 * sigmaAnn * sigmaAnn * tYears
			: (driftAnn - 0.5 * sigmaAnn * sigmaAnn) * tYears;
	const d2 = (Math.log(spot / strike) + driftTerm) / vt;
	const pAbove = clampProb(useT3 ? studentT3Cdf(d2) : normCdf(d2));
	return direction === "above" ? pAbove : 1 - pAbove;
}

/** Digital bucket probability P(lowStrike <= S_T <= highStrike) with optional annualized drift `driftAnn`. */
export function digitalBucketProb(
	spot: number,
	lowStrike: number,
	highStrike: number,
	sigmaAnn: number,
	tYears: number,
	useT3 = false,
	driftAnn = 0,
): number {
	if (
		!Number.isFinite(spot) ||
		!Number.isFinite(lowStrike) ||
		!Number.isFinite(highStrike) ||
		!Number.isFinite(sigmaAnn) ||
		!Number.isFinite(tYears) ||
		!Number.isFinite(driftAnn) ||
		spot <= 0 ||
		lowStrike <= 0 ||
		highStrike <= lowStrike ||
		sigmaAnn <= 0 ||
		tYears <= 0
	) {
		return 0;
	}
	const pAboveLow = digitalAboveProb(
		spot,
		lowStrike,
		sigmaAnn,
		tYears,
		"above",
		useT3,
		driftAnn,
	);
	const pAboveHigh = digitalAboveProb(
		spot,
		highStrike,
		sigmaAnn,
		tYears,
		"above",
		useT3,
		driftAnn,
	);
	return clampProb(pAboveLow - pAboveHigh);
}

/**
 * Compute clamped annualized log-carry `ln(futurePrice / spot) / tYears`.
 * Returns `null` when any input is non-finite or non-positive.
 */
export function computeAnnualizedForwardCarry(
	spot: number,
	futurePrice: number,
	tYears: number,
	maxAbsCarry = 2.0,
): number | null {
	if (
		!Number.isFinite(spot) ||
		!Number.isFinite(futurePrice) ||
		!Number.isFinite(tYears) ||
		!Number.isFinite(maxAbsCarry) ||
		spot <= 0 ||
		futurePrice <= 0 ||
		tYears <= 0 ||
		maxAbsCarry <= 0
	) {
		return null;
	}
	const carry = Math.log(futurePrice / spot) / tYears;
	if (!Number.isFinite(carry)) return null;
	return Math.max(-maxAbsCarry, Math.min(maxAbsCarry, carry));
}

/**
 * Anchor a forward price `F(T) = spot * exp(clamp(carryRateAnn * tYears, ±maxLogShift))`.
 * Returns `null` when inputs are invalid (`spot <= 0`, `tYears < 0`, `maxLogShift <= 0`).
 */
export function computeCarryAnchoredForward(
	spot: number,
	carryRateAnn: number,
	tYears: number,
	maxLogShift = 0.25,
): number | null {
	if (
		!Number.isFinite(spot) ||
		!Number.isFinite(carryRateAnn) ||
		!Number.isFinite(tYears) ||
		!Number.isFinite(maxLogShift) ||
		spot <= 0 ||
		tYears < 0 ||
		maxLogShift <= 0
	) {
		return null;
	}
	const shift = Math.max(
		-maxLogShift,
		Math.min(maxLogShift, carryRateAnn * tYears),
	);
	const fwd = spot * Math.exp(shift);
	return Number.isFinite(fwd) && fwd > 0 ? fwd : null;
}

/**
 * Apply the weighted Breeden-Litzenberger digital skew correction
 * `-skewWeight * phi(d2) * (dw/dk) / (2 * sqrt(w))` to a base digital probability.
 */
export function applyBreedenLitzenbergerSkewAdjustment(
	baseProb: number,
	logMoneyness: number,
	totalVariance: number,
	varianceSlopeWp: number,
	direction: "above" | "below",
	skewWeight: number,
): number {
	if (
		!Number.isFinite(baseProb) ||
		!Number.isFinite(logMoneyness) ||
		!Number.isFinite(totalVariance) ||
		!Number.isFinite(varianceSlopeWp) ||
		!Number.isFinite(skewWeight) ||
		skewWeight <= 0 ||
		totalVariance <= 0
	) {
		return clampProb(baseProb);
	}
	const sqW = Math.sqrt(totalVariance);
	const d2 = -logMoneyness / sqW - 0.5 * sqW;
	const deltaAbove =
		(-skewWeight * (normPdf(d2) * varianceSlopeWp)) / (2 * sqW);
	if (!Number.isFinite(deltaAbove)) return clampProb(baseProb);
	return clampProb(
		baseProb + (direction === "above" ? deltaAbove : -deltaAbove),
	);
}

/** Zero-drift Brownian reflection one-touch probability. */
export function oneTouchReflectionProb(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	tYears: number,
	useT3 = false,
): number {
	if (spot <= 0 || barrier <= 0 || sigmaAnn <= 0 || tYears <= 0) return 0;
	if (spot === barrier) return 1;
	const d = Math.abs(Math.log(barrier / spot));
	const vt = sigmaAnn * Math.sqrt(tYears);
	const cdf = useT3 ? studentT3Cdf : normCdf;
	return clampProb(2 * (1 - cdf(d / vt)));
}

function expScaledNormCdf(scale: number, z: number): number {
	if (z >= -8) {
		if (scale > 700) return 1;
		return Math.exp(scale) * normCdf(z);
	}
	const absZ = Math.abs(z);
	const logApprox = scale - 0.5 * z * z - Math.log(absZ) - 0.5 * LOG_2PI;
	if (logApprox < -700) return 0;
	if (logApprox > 0) return 1;
	return Math.exp(logApprox);
}

/** Exact asymmetric GBM martingale (r=0, m=-0.5*sigma^2) one-touch probability. */
export function oneTouchGbmProb(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	tYears: number,
	touchDir: "up" | "down",
): number {
	if (spot <= 0 || barrier <= 0 || sigmaAnn <= 0 || tYears <= 0) return 0;
	if (touchDir === "up" && spot >= barrier) return 1;
	if (touchDir === "down" && spot <= barrier) return 1;
	const vt = sigmaAnn * Math.sqrt(tYears);
	const halfSig2T = 0.5 * sigmaAnn * sigmaAnn * tYears;
	if (touchDir === "up") {
		const b = Math.log(barrier / spot);
		return clampProb(
			normCdf((-b - halfSig2T) / vt) +
				expScaledNormCdf(-b, (-b + halfSig2T) / vt),
		);
	}
	const a = Math.log(spot / barrier);
	return clampProb(
		normCdf((-a + halfSig2T) / vt) + expScaledNormCdf(a, (-a - halfSig2T) / vt),
	);
}

/** Broadie-Glasserman-Kou (1997) discrete-monitoring continuity constant `-zeta(1/2)/sqrt(2*pi)`. */
export const BROADIE_GLASSERMAN_KOU_BETA = 0.5825972;

const MAXWELL_BOLTZMANN_QUAD_N = 32;
const MAXWELL_BOLTZMANN_U_MAX = 6.5;

const MAXWELL_BOLTZMANN_NODES: ReadonlyArray<{
	readonly u: number;
	readonly weight: number;
}> = (() => {
	const raw: Array<{ u: number; w: number }> = [];
	let wSum = 0;
	const normConst = Math.sqrt(2 / Math.PI);
	for (let i = 0; i < MAXWELL_BOLTZMANN_QUAD_N; i += 1) {
		const t = (i + 0.5) / MAXWELL_BOLTZMANN_QUAD_N;
		const u = MAXWELL_BOLTZMANN_U_MAX * t * t;
		const duDt = 2 * MAXWELL_BOLTZMANN_U_MAX * t;
		const pdf = normConst * u * u * Math.exp(-0.5 * u * u);
		const w = (pdf * duDt) / MAXWELL_BOLTZMANN_QUAD_N;
		raw.push({ u, w });
		wSum += w;
	}
	return Object.freeze(
		raw.map((entry) =>
			Object.freeze({
				u: entry.u,
				weight: wSum > 0 ? entry.w / wSum : 1 / MAXWELL_BOLTZMANN_QUAD_N,
			}),
		),
	);
})();

/**
 * Broadie-Glasserman-Kou (1997) discrete-monitoring barrier log-distance shift:
 * `|ln(barrier/spot)| + beta * sigmaAnn * sqrt(monitoringStepYears)`.
 */
export function broadieGlassermanKouBarrierDistance(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	monitoringStepYears: number,
): number {
	if (
		Number.isNaN(spot) ||
		Number.isNaN(barrier) ||
		Number.isNaN(sigmaAnn) ||
		Number.isNaN(monitoringStepYears)
	) {
		return Number.NaN;
	}
	if (
		!Number.isFinite(spot) ||
		!Number.isFinite(barrier) ||
		!Number.isFinite(sigmaAnn) ||
		!Number.isFinite(monitoringStepYears) ||
		spot <= 0 ||
		barrier <= 0 ||
		sigmaAnn <= 0 ||
		monitoringStepYears < 0
	) {
		return 0;
	}
	return (
		Math.abs(Math.log(barrier / spot)) +
		BROADIE_GLASSERMAN_KOU_BETA * sigmaAnn * Math.sqrt(monitoringStepYears)
	);
}

/**
 * Overflow-free drifted GBM one-touch probability with optional BGK discrete
 * monitoring shift (`monitoringStepYears >= 0`). Uses the exact identity
 * `scale - 0.5 * z2^2 === -0.5 * z1^2` with Mill's ratio expansion when `z2 < -8`.
 */
export function oneTouchDriftedGbmProb(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	tYears: number,
	touchDir: "up" | "down",
	driftAnn = 0,
	monitoringStepYears = 0,
): number {
	if (
		Number.isNaN(spot) ||
		Number.isNaN(barrier) ||
		Number.isNaN(sigmaAnn) ||
		Number.isNaN(tYears) ||
		Number.isNaN(driftAnn) ||
		Number.isNaN(monitoringStepYears)
	) {
		return Number.NaN;
	}
	if (
		!Number.isFinite(spot) ||
		!Number.isFinite(barrier) ||
		!Number.isFinite(sigmaAnn) ||
		!Number.isFinite(tYears) ||
		!Number.isFinite(driftAnn) ||
		!Number.isFinite(monitoringStepYears) ||
		spot <= 0 ||
		barrier <= 0 ||
		sigmaAnn <= 0 ||
		tYears <= 0 ||
		monitoringStepYears < 0
	) {
		return 0;
	}
	if (touchDir === "up" && spot >= barrier) return 1;
	if (touchDir === "down" && spot <= barrier) return 1;

	const d = broadieGlassermanKouBarrierDistance(
		spot,
		barrier,
		sigmaAnn,
		monitoringStepYears,
	);
	const vt = sigmaAnn * Math.sqrt(tYears);
	if (!Number.isFinite(vt) || vt <= 0) return 0;

	const m = driftAnn - 0.5 * sigmaAnn * sigmaAnn;
	const mDir = touchDir === "up" ? m : -m;
	const z1 = (-d + mDir * tYears) / vt;
	const z2 = (-d - mDir * tYears) / vt;
	const scale = (2 * mDir * d) / (sigmaAnn * sigmaAnn);

	let term2: number;
	if (z2 < -8) {
		const invZ2 = 1 / z2;
		const invZ2Sq = invZ2 * invZ2;
		term2 =
			(normPdf(z1) / Math.abs(z2)) * (1 - invZ2Sq + 3 * invZ2Sq * invZ2Sq);
	} else {
		term2 = scale > 700 ? 1 : Math.exp(scale) * normCdf(z2);
	}
	return clampProb(normCdf(z1) + term2);
}

/**
 * Normal-inverse-chi2 scale-mixture one-touch probability with exact unit-variance
 * Student-t3 return marginals (`U = sqrt(chi2_3)`, `sigmaCond = sigmaAnn / U`),
 * preserving continuous GBM path physics, drift, BGK monitoring shift, UP/DOWN
 * asymmetry, and Doob's martingale upper bound `P_up(drift=0) <= spot / barrier`.
 */
export function oneTouchStudentT3ScaleMixtureProb(
	spot: number,
	barrier: number,
	sigmaAnn: number,
	tYears: number,
	touchDir: "up" | "down",
	driftAnn = 0,
	monitoringStepYears = 0,
): number {
	if (
		Number.isNaN(spot) ||
		Number.isNaN(barrier) ||
		Number.isNaN(sigmaAnn) ||
		Number.isNaN(tYears) ||
		Number.isNaN(driftAnn) ||
		Number.isNaN(monitoringStepYears)
	) {
		return Number.NaN;
	}
	if (
		!Number.isFinite(spot) ||
		!Number.isFinite(barrier) ||
		!Number.isFinite(sigmaAnn) ||
		!Number.isFinite(tYears) ||
		!Number.isFinite(driftAnn) ||
		!Number.isFinite(monitoringStepYears) ||
		spot <= 0 ||
		barrier <= 0 ||
		sigmaAnn <= 0 ||
		tYears <= 0 ||
		monitoringStepYears < 0
	) {
		return 0;
	}
	if (touchDir === "up" && spot >= barrier) return 1;
	if (touchDir === "down" && spot <= barrier) return 1;

	let sum = 0;
	for (const node of MAXWELL_BOLTZMANN_NODES) {
		const sigmaCond = sigmaAnn / node.u;
		if (!Number.isFinite(sigmaCond) || sigmaCond <= 0) continue;
		sum +=
			node.weight *
			oneTouchDriftedGbmProb(
				spot,
				barrier,
				sigmaCond,
				tYears,
				touchDir,
				driftAnn,
				monitoringStepYears,
			);
	}
	return clampProb(sum);
}

/** Global minimum total variance at the raw SVI vertex. */
export function sviVertexMinVariance(params: SviSliceParams): number {
	const disc = 1 - params.rho * params.rho;
	if (disc <= 0) return Number.NaN;
	return params.a + params.b * params.sigma * Math.sqrt(disc);
}

/** Raw SVI total implied variance w(k) = a + b*(rho*(k-m) + sqrt((k-m)^2 + sigma^2)). */
export function sviTotalVariance(k: number, params: SviSliceParams): number {
	const dk = k - params.m;
	return (
		params.a +
		params.b *
			(params.rho * dk + Math.sqrt(dk * dk + params.sigma * params.sigma))
	);
}

/** First derivative dw/dk of raw SVI total variance. */
export function sviTotalVarianceDerivative(
	k: number,
	params: SviSliceParams,
): number {
	const dk = k - params.m;
	const denom = Math.sqrt(dk * dk + params.sigma * params.sigma);
	return params.b * (params.rho + dk / denom);
}

/** Second derivative d^2w/dk^2 of raw SVI total variance. */
export function sviTotalVarianceSecondDerivative(
	k: number,
	params: SviSliceParams,
): number {
	const dk = k - params.m;
	const base = dk * dk + params.sigma * params.sigma;
	return (params.b * params.sigma * params.sigma) / (base * Math.sqrt(base));
}

/** Gatheral-Jacquier (2014) Durrleman density function g(k); butterfly-free requires g(k) >= 0. */
export function sviDurrlemanG(k: number, params: SviSliceParams): number {
	const w = sviTotalVariance(k, params);
	if (!Number.isFinite(w) || w <= 0) return Number.NEGATIVE_INFINITY;
	const wp = sviTotalVarianceDerivative(k, params);
	const wpp = sviTotalVarianceSecondDerivative(k, params);
	const term1 = 1 - (k * wp) / (2 * w);
	return term1 * term1 - wp * wp * 0.25 * (1 / w + 0.25) + 0.5 * wpp;
}

export interface DiurnalVarianceProfile {
	readonly weekdayWeights: readonly number[];
	readonly weekendWeights: readonly number[];
	readonly weekendToWeekdayRatio: number;
}

export interface HourlyVarianceSample {
	readonly hourStartMs: number;
	readonly variance: number;
}

const HOUR_MS_MATH = 3_600_000;
const DAY_MS_MATH = 86_400_000;
const WEEK_HOURS_MATH = 168;
const WEEK_MS_MATH = WEEK_HOURS_MATH * HOUR_MS_MATH;

/** Normalized forward Black-76 call price C(k)/F = Phi(d1) - e^k Phi(d2). */
export function sviBlack76CallNormalized(
	k: number,
	params: SviSliceParams,
): number | null {
	const w = sviTotalVariance(k, params);
	if (!Number.isFinite(w) || w <= 0) return null;
	const sqW = Math.sqrt(w);
	const d1 = -k / sqW + 0.5 * sqW;
	const d2 = d1 - sqW;
	return normCdf(d1) - Math.exp(k) * normCdf(d2);
}

/**
 * Normalized forward Black-76 call price C(k)/F using calendar-free linear
 * total-variance interpolation `w(k) = (1 - alpha)*w1(k) + alpha*w2(k)` between
 * bracketing raw SVI slices. Rejects calendar inversions `w2 < w1 - EPS`.
 */
export function sviInterpolatedBlack76CallNormalized(
	k: number,
	lower: SviSliceParams,
	upper: SviSliceParams,
	alpha: number,
): number | null {
	if (
		!Number.isFinite(k) ||
		!Number.isFinite(alpha) ||
		alpha < 0 ||
		alpha > 1 ||
		!Number.isFinite(lower.a) ||
		!Number.isFinite(lower.b) ||
		!Number.isFinite(lower.rho) ||
		!Number.isFinite(lower.m) ||
		!Number.isFinite(lower.sigma) ||
		!Number.isFinite(upper.a) ||
		!Number.isFinite(upper.b) ||
		!Number.isFinite(upper.rho) ||
		!Number.isFinite(upper.m) ||
		!Number.isFinite(upper.sigma)
	) {
		return null;
	}
	const w1 = sviTotalVariance(k, lower);
	const w2 = sviTotalVariance(k, upper);
	if (!Number.isFinite(w1) || !Number.isFinite(w2) || w1 <= 0 || w2 <= 0) {
		return null;
	}
	if (w2 < w1 - EPS) return null;
	const w = (1 - alpha) * w1 + alpha * w2;
	if (!Number.isFinite(w) || w <= 0) return null;
	const sqW = Math.sqrt(w);
	const d1 = -k / sqW + 0.5 * sqW;
	const d2 = d1 - sqW;
	return normCdf(d1) - Math.exp(k) * normCdf(d2);
}

/**
 * Exact Breeden-Litzenberger digital P(S_T > K) extracted from a raw SVI slice,
 * guarded by parameter finiteness, Lee (2004) / Gatheral-Jacquier (2014) Cor. 4.1
 * wing bound `b*(1+|rho|) <= 2`, global vertex positivity `wMin > 0`, and
 * Durrleman `g(k) >= minDurrlemanG` on stencil `[k - 0.01, k, k + 0.01]`.
 */
export function sviBreedenLitzenbergerAboveProb(
	k: number,
	params: SviSliceParams,
	minDurrlemanG = 0,
): SviDigitalResult {
	if (
		!Number.isFinite(k) ||
		!Number.isFinite(params.a) ||
		!Number.isFinite(params.b) ||
		!Number.isFinite(params.rho) ||
		!Number.isFinite(params.m) ||
		!Number.isFinite(params.sigma) ||
		!Number.isFinite(minDurrlemanG)
	) {
		return { ok: false, detail: "svi_non_finite_param" };
	}
	if (params.b < 0 || Math.abs(params.rho) >= 1 || params.sigma <= 0) {
		return { ok: false, detail: "svi_invalid_domain" };
	}
	const wingMomentSlope = params.b * (1 + Math.abs(params.rho));
	if (wingMomentSlope > 2 + EPS) {
		return { ok: false, detail: "svi_lee_wing_bound_exceeded" };
	}
	const wMin = sviVertexMinVariance(params);
	if (!Number.isFinite(wMin) || wMin <= 0) {
		return { ok: false, detail: "svi_vertex_non_positive_variance" };
	}

	let gCenter = Number.NEGATIVE_INFINITY;
	for (const offset of [-SVI_STENCIL_STEP, 0, SVI_STENCIL_STEP]) {
		const ks = k + offset;
		const ws = sviTotalVariance(ks, params);
		if (!Number.isFinite(ws) || ws <= 0) {
			return { ok: false, detail: "svi_non_positive_stencil_variance" };
		}
		const gs = sviDurrlemanG(ks, params);
		if (!Number.isFinite(gs) || gs < minDurrlemanG) {
			return { ok: false, detail: "svi_durrleman_butterfly_violation" };
		}
		if (offset === 0) gCenter = gs;
	}

	const w = sviTotalVariance(k, params);
	const wp = sviTotalVarianceDerivative(k, params);
	const sqW = Math.sqrt(w);
	const d2 = -k / sqW - 0.5 * sqW;
	const pAbove = normCdf(d2) - (normPdf(d2) * wp) / (2 * sqW);
	if (!Number.isFinite(pAbove) || pAbove < -EPS || pAbove > 1 + EPS) {
		return { ok: false, detail: "svi_bl_probability_out_of_bounds" };
	}
	return {
		ok: true,
		prob: clampProb(pAbove),
		totalVariance: w,
		slopeWp: wp,
		durrlemanG: gCenter,
		wingMomentSlope,
	};
}

/**
 * Exact Breeden-Litzenberger digital P(S_T > K) from linearly interpolated
 * total variance `w(k) = (1 - alpha)*w1(k) + alpha*w2(k)` between two bracketing
 * raw SVI slices, enforcing endpoint Lee/vertex validity, calendar no-arbitrage
 * (`w2 >= w1 - EPS`), and Durrleman `g(k) >= minDurrlemanG` on the stencil.
 */
export function sviInterpolatedBreedenLitzenbergerAboveProb(
	k: number,
	lower: SviSliceParams,
	upper: SviSliceParams,
	alpha: number,
	minDurrlemanG = 0,
): SviDigitalResult {
	if (
		!Number.isFinite(k) ||
		!Number.isFinite(alpha) ||
		!Number.isFinite(minDurrlemanG) ||
		!Number.isFinite(lower.a) ||
		!Number.isFinite(lower.b) ||
		!Number.isFinite(lower.rho) ||
		!Number.isFinite(lower.m) ||
		!Number.isFinite(lower.sigma) ||
		!Number.isFinite(upper.a) ||
		!Number.isFinite(upper.b) ||
		!Number.isFinite(upper.rho) ||
		!Number.isFinite(upper.m) ||
		!Number.isFinite(upper.sigma)
	) {
		return { ok: false, detail: "svi_non_finite_param" };
	}
	if (alpha < 0 || alpha > 1) {
		return { ok: false, detail: "svi_invalid_alpha" };
	}
	if (
		lower.b < 0 ||
		Math.abs(lower.rho) >= 1 ||
		lower.sigma <= 0 ||
		upper.b < 0 ||
		Math.abs(upper.rho) >= 1 ||
		upper.sigma <= 0
	) {
		return { ok: false, detail: "svi_invalid_domain" };
	}
	const lowerWing = lower.b * (1 + Math.abs(lower.rho));
	const upperWing = upper.b * (1 + Math.abs(upper.rho));
	if (lowerWing > 2 + EPS || upperWing > 2 + EPS) {
		return { ok: false, detail: "svi_lee_wing_bound_exceeded" };
	}
	const wMinLow = sviVertexMinVariance(lower);
	const wMinHigh = sviVertexMinVariance(upper);
	if (
		!Number.isFinite(wMinLow) ||
		wMinLow <= 0 ||
		!Number.isFinite(wMinHigh) ||
		wMinHigh <= 0
	) {
		return { ok: false, detail: "svi_vertex_non_positive_variance" };
	}

	let gCenter = Number.NEGATIVE_INFINITY;
	let wCenter = 0;
	let wpCenter = 0;
	for (const offset of [-SVI_STENCIL_STEP, 0, SVI_STENCIL_STEP]) {
		const ks = k + offset;
		const w1 = sviTotalVariance(ks, lower);
		const w2 = sviTotalVariance(ks, upper);
		if (!Number.isFinite(w1) || !Number.isFinite(w2) || w1 <= 0 || w2 <= 0) {
			return { ok: false, detail: "svi_non_positive_stencil_variance" };
		}
		if (w2 < w1 - EPS) {
			return { ok: false, detail: "svi_calendar_arbitrage_violation" };
		}
		const wp1 = sviTotalVarianceDerivative(ks, lower);
		const wp2 = sviTotalVarianceDerivative(ks, upper);
		const wpp1 = sviTotalVarianceSecondDerivative(ks, lower);
		const wpp2 = sviTotalVarianceSecondDerivative(ks, upper);
		const w = (1 - alpha) * w1 + alpha * w2;
		const wp = (1 - alpha) * wp1 + alpha * wp2;
		const wpp = (1 - alpha) * wpp1 + alpha * wpp2;
		const term1 = 1 - (ks * wp) / (2 * w);
		const gs = term1 * term1 - wp * wp * 0.25 * (1 / w + 0.25) + 0.5 * wpp;
		if (!Number.isFinite(gs) || gs < minDurrlemanG) {
			return { ok: false, detail: "svi_durrleman_butterfly_violation" };
		}
		if (offset === 0) {
			gCenter = gs;
			wCenter = w;
			wpCenter = wp;
		}
	}

	const sqW = Math.sqrt(wCenter);
	const d2 = -k / sqW - 0.5 * sqW;
	const pAbove = normCdf(d2) - (normPdf(d2) * wpCenter) / (2 * sqW);
	if (!Number.isFinite(pAbove) || pAbove < -EPS || pAbove > 1 + EPS) {
		return { ok: false, detail: "svi_bl_probability_out_of_bounds" };
	}
	return {
		ok: true,
		prob: clampProb(pAbove),
		totalVariance: wCenter,
		slopeWp: wpCenter,
		durrlemanG: gCenter,
		wingMomentSlope: (1 - alpha) * lowerWing + alpha * upperWing,
	};
}

function flatDiurnalVarianceProfile(): DiurnalVarianceProfile {
	return {
		weekdayWeights: Array.from({ length: 24 }, () => 1),
		weekendWeights: Array.from({ length: 24 }, () => 1),
		weekendToWeekdayRatio: 1,
	};
}

function diurnalBucketForHourIdx(hourIdx: number): {
	readonly utcHour: number;
	readonly isWeekend: boolean;
} {
	const utcHour = ((hourIdx % 24) + 24) % 24;
	const dayIdx = Math.floor(hourIdx / 24);
	// Unix epoch 1970-01-01 was Thursday (day 4, with 0=Sun, 6=Sat).
	const utcDow = (((dayIdx + 4) % 7) + 7) % 7;
	return { utcHour, isWeekend: utcDow === 0 || utcDow === 6 };
}

/**
 * Build a strictly causal 48-bucket (24 weekday x 24 weekend UTC hours) diurnal
 * realized-variance profile using integer epoch arithmetic only (zero `Date` I/O).
 * Ignores non-finite/negative samples and any hour not completed by `asOfMs`.
 * Normalized so `(5 * sum(weekdayWeights) + 2 * sum(weekendWeights)) / 168 === 1`.
 */
export function buildCausalDiurnalVarianceProfile(
	samples: readonly HourlyVarianceSample[],
	asOfMs: number,
	options: {
		readonly priorWeightDays?: number;
		readonly minWeight?: number;
		readonly maxWeight?: number;
	} = {},
): DiurnalVarianceProfile {
	if (!Number.isFinite(asOfMs) || samples.length === 0) {
		return flatDiurnalVarianceProfile();
	}
	const priorWeightDays =
		options.priorWeightDays !== undefined &&
		Number.isFinite(options.priorWeightDays) &&
		options.priorWeightDays >= 0
			? options.priorWeightDays
			: 3;
	const minWeight =
		options.minWeight !== undefined &&
		Number.isFinite(options.minWeight) &&
		options.minWeight > 0
			? options.minWeight
			: 0.25;
	const maxWeight =
		options.maxWeight !== undefined &&
		Number.isFinite(options.maxWeight) &&
		options.maxWeight >= minWeight
			? options.maxWeight
			: Math.max(minWeight, 4.0);

	const wkSum = new Array<number>(24).fill(0);
	const wkCnt = new Array<number>(24).fill(0);
	const weSum = new Array<number>(24).fill(0);
	const weCnt = new Array<number>(24).fill(0);
	let totalSum = 0;
	let totalCnt = 0;

	for (const sample of samples) {
		if (
			!Number.isFinite(sample.hourStartMs) ||
			!Number.isFinite(sample.variance) ||
			sample.variance < 0
		) {
			continue;
		}
		if (sample.hourStartMs + HOUR_MS_MATH > asOfMs) continue;
		const hourIdx = Math.floor(sample.hourStartMs / HOUR_MS_MATH);
		const dayIdx = Math.floor(sample.hourStartMs / DAY_MS_MATH);
		const utcHour = ((hourIdx % 24) + 24) % 24;
		const utcDow = (((dayIdx + 4) % 7) + 7) % 7;
		if (utcDow === 0 || utcDow === 6) {
			weSum[utcHour] = (weSum[utcHour] as number) + sample.variance;
			weCnt[utcHour] = (weCnt[utcHour] as number) + 1;
		} else {
			wkSum[utcHour] = (wkSum[utcHour] as number) + sample.variance;
			wkCnt[utcHour] = (wkCnt[utcHour] as number) + 1;
		}
		totalSum += sample.variance;
		totalCnt += 1;
	}

	if (totalCnt === 0 || totalSum <= 0) {
		return flatDiurnalVarianceProfile();
	}
	const globalMean = totalSum / totalCnt;
	const rawWk = new Array<number>(24);
	const rawWe = new Array<number>(24);
	let wkRawTotal = 0;
	let weRawTotal = 0;
	for (let h = 0; h < 24; h += 1) {
		const estWk =
			((wkSum[h] as number) + priorWeightDays * globalMean) /
			((wkCnt[h] as number) + priorWeightDays);
		const wWk = Math.min(maxWeight, Math.max(minWeight, estWk / globalMean));
		rawWk[h] = wWk;
		wkRawTotal += wWk;

		const estWe =
			((weSum[h] as number) + priorWeightDays * globalMean) /
			((weCnt[h] as number) + priorWeightDays);
		const wWe = Math.min(maxWeight, Math.max(minWeight, estWe / globalMean));
		rawWe[h] = wWe;
		weRawTotal += wWe;
	}
	const normMean = (5 * wkRawTotal + 2 * weRawTotal) / WEEK_HOURS_MATH;
	if (!Number.isFinite(normMean) || normMean <= 0) {
		return flatDiurnalVarianceProfile();
	}
	const weekdayWeights = rawWk.map((w) => (w as number) / normMean);
	const weekendWeights = rawWe.map((w) => (w as number) / normMean);
	const wkNormSum = weekdayWeights.reduce((acc, w) => acc + w, 0);
	const weNormSum = weekendWeights.reduce((acc, w) => acc + w, 0);
	return {
		weekdayWeights,
		weekendWeights,
		weekendToWeekdayRatio: wkNormSum > 0 ? weNormSum / wkNormSum : 1,
	};
}

/**
 * Integrate diurnal variance-hours over `[startMs, endMs]` in `O(1)` full weeks
 * plus the remainder hour segments using integer UTC epoch math.
 */
export function integrateDiurnalVarianceHours(
	startMs: number,
	endMs: number,
	profile: DiurnalVarianceProfile,
): number {
	if (
		!Number.isFinite(startMs) ||
		!Number.isFinite(endMs) ||
		endMs <= startMs
	) {
		return 0;
	}
	const spanMs = endMs - startMs;
	const fullWeeks = Math.floor(spanMs / WEEK_MS_MATH);
	let acc = fullWeeks * WEEK_HOURS_MATH;
	let curMs = startMs + fullWeeks * WEEK_MS_MATH;
	while (curMs < endMs) {
		const hourIdx = Math.floor(curMs / HOUR_MS_MATH);
		const nextHourMs = (hourIdx + 1) * HOUR_MS_MATH;
		const segEndMs = nextHourMs < endMs ? nextHourMs : endMs;
		const fracHour = (segEndMs - curMs) / HOUR_MS_MATH;
		const { utcHour, isWeekend } = diurnalBucketForHourIdx(hourIdx);
		const weight = isWeekend
			? (profile.weekendWeights[utcHour] ?? 1)
			: (profile.weekdayWeights[utcHour] ?? 1);
		acc += fracHour * (Number.isFinite(weight) && weight > 0 ? weight : 1);
		curMs = segEndMs;
	}
	return acc;
}

/** Ratio of diurnal variance-hours to calendar hours over `[asOfMs, expiryAtMs]`. */
export function computeDiurnalVarianceMultiplier(
	asOfMs: number,
	expiryAtMs: number,
	profile: DiurnalVarianceProfile,
): number {
	if (
		!Number.isFinite(asOfMs) ||
		!Number.isFinite(expiryAtMs) ||
		expiryAtMs <= asOfMs
	) {
		return 1;
	}
	const calHours = (expiryAtMs - asOfMs) / HOUR_MS_MATH;
	const varHours = integrateDiurnalVarianceHours(asOfMs, expiryAtMs, profile);
	return Number.isFinite(varHours) && varHours > 0 && calHours > 0
		? varHours / calHours
		: 1;
}

/**
 * Diurnal variance fraction `(V(asOf, target) - V(asOf, lower)) / (V(asOf, upper) - V(asOf, lower))`
 * clamped to `[0, 1]`, falling back to calendar fraction when denominator is non-positive.
 */
export function computeDiurnalVarianceFraction(
	asOfMs: number,
	lowerExpiryMs: number,
	targetExpiryMs: number,
	upperExpiryMs: number,
	profile: DiurnalVarianceProfile,
): number {
	if (
		!Number.isFinite(asOfMs) ||
		!Number.isFinite(lowerExpiryMs) ||
		!Number.isFinite(targetExpiryMs) ||
		!Number.isFinite(upperExpiryMs) ||
		upperExpiryMs <= lowerExpiryMs
	) {
		return 0;
	}
	if (targetExpiryMs <= lowerExpiryMs) return 0;
	if (targetExpiryMs >= upperExpiryMs) return 1;
	const vLow = integrateDiurnalVarianceHours(asOfMs, lowerExpiryMs, profile);
	const vTarget = integrateDiurnalVarianceHours(
		asOfMs,
		targetExpiryMs,
		profile,
	);
	const vHigh = integrateDiurnalVarianceHours(asOfMs, upperExpiryMs, profile);
	const denom = vHigh - vLow;
	if (!Number.isFinite(denom) || denom <= 0) {
		return Math.min(
			1,
			Math.max(
				0,
				(targetExpiryMs - lowerExpiryMs) / (upperExpiryMs - lowerExpiryMs),
			),
		);
	}
	return Math.min(1, Math.max(0, (vTarget - vLow) / denom));
}

/**
 * Solve unique power-law devig exponent `k > 0` satisfying `sum(m_j^k) = 1`
 * for `n >= 2` strictly interior probabilities `m_j in (0, 1)`.
 * Uses dynamic bracketing followed by 64-iteration bisection.
 */
export function solvePowerDevigExponent(
	probs: readonly number[],
): number | null {
	if (probs.length < 2) return null;
	for (const p of probs) {
		if (!Number.isFinite(p) || p <= 0 || p >= 1) return null;
	}
	const residual = (k: number): number => {
		let sum = 0;
		for (const p of probs) sum += p ** k;
		return sum - 1;
	};
	const f1 = residual(1);
	if (Math.abs(f1) <= 1e-13) return 1;
	let lo = 1;
	let hi = 1;
	if (f1 > 0) {
		for (let i = 0; i < 64 && residual(hi) > 0; i += 1) {
			hi *= 2;
		}
		if (residual(hi) > 0) return null;
	} else {
		for (let i = 0; i < 64 && residual(lo) < 0; i += 1) {
			lo *= 0.5;
		}
		if (residual(lo) < 0) return null;
	}
	for (let i = 0; i < 64; i += 1) {
		const mid = 0.5 * (lo + hi);
		const fMid = residual(mid);
		if (Math.abs(fMid) <= 1e-13 || hi - lo <= 1e-13) return mid;
		if (fMid > 0) lo = mid;
		else hi = mid;
	}
	return 0.5 * (lo + hi);
}

/**
 * Solve Shin (1993) insider-trading devigged probabilities for `n >= 2`
 * strictly interior implied probabilities `p_i in (0, 1)`. Falls back cleanly
 * to proportional normalization when `sum(p_i) <= 1`.
 */
export function solveShinDevig(
	probs: readonly number[],
): readonly number[] | null {
	if (probs.length < 2) return null;
	let sum = 0;
	for (const p of probs) {
		if (!Number.isFinite(p) || p <= 0 || p >= 1) return null;
		sum += p;
	}
	if (!Number.isFinite(sum) || sum <= 0) return null;
	if (sum <= 1) {
		return probs.map((p) => p / sum);
	}
	const evalZ = (z: number): number[] => {
		const denom = 2 * (1 - z);
		const z2 = z * z;
		const out: number[] = [];
		for (const p of probs) {
			out.push((Math.sqrt(z2 + (4 * (1 - z) * p * p) / sum) - z) / denom);
		}
		return out;
	};
	let lo = 0;
	let hi = 1 - 1e-9;
	for (let i = 0; i < 64; i += 1) {
		const mid = 0.5 * (lo + hi);
		const qs = evalZ(mid);
		let total = 0;
		for (const q of qs) total += q;
		if (Math.abs(total - 1) <= 1e-13 || hi - lo <= 1e-13) {
			return qs.map((q) => q / total);
		}
		if (total > 1) lo = mid;
		else hi = mid;
	}
	const finalQs = evalZ(0.5 * (lo + hi));
	let total = 0;
	for (const q of finalQs) total += q;
	if (!Number.isFinite(total) || total <= 0) return null;
	return finalQs.map((q) => q / total);
}

/**
 * Peak-centered log-space Poisson PMF table over `k = 0..kMax`, normalized to sum to 1.
 */
export function poissonPmfTable(
	lambda: number,
	maxK?: number,
): readonly number[] | null {
	if (!Number.isFinite(lambda) || lambda < 0 || lambda > 100) return null;
	if (lambda === 0) return [1];
	const kMax =
		maxK !== undefined
			? Math.floor(maxK)
			: Math.min(
					160,
					Math.max(20, Math.ceil(lambda + 10 * Math.sqrt(Math.max(1, lambda)))),
				);
	if (!Number.isFinite(kMax) || kMax < 0 || kMax > 300) return null;
	const logLambda = Math.log(lambda);
	const logProbs = new Array<number>(kMax + 1);
	let logFact = 0;
	let maxLog = Number.NEGATIVE_INFINITY;
	for (let k = 0; k <= kMax; k += 1) {
		if (k > 0) logFact += Math.log(k);
		const lp = k * logLambda - lambda - logFact;
		logProbs[k] = lp;
		if (lp > maxLog) maxLog = lp;
	}
	const weights = new Array<number>(kMax + 1);
	let sum = 0;
	for (let k = 0; k <= kMax; k += 1) {
		const w = Math.exp((logProbs[k] as number) - maxLog);
		weights[k] = w;
		sum += w;
	}
	if (!Number.isFinite(sum) || sum <= 0) return null;
	return weights.map((w) => w / sum);
}

/**
 * Exact Skellam win/draw/loss probabilities for remaining independent Poisson
 * goals `(lambdaHome, lambdaAway)` starting from integer `scoreDiff = home - away`.
 */
export function skellamOutcomeProbs(
	lambdaHome: number,
	lambdaAway: number,
	scoreDiff: number,
): {
	readonly pHomeWin: number;
	readonly pDraw: number;
	readonly pAwayWin: number;
} | null {
	if (
		!Number.isFinite(lambdaHome) ||
		!Number.isFinite(lambdaAway) ||
		lambdaHome < 0 ||
		lambdaAway < 0 ||
		!Number.isInteger(scoreDiff)
	) {
		return null;
	}
	const pH = poissonPmfTable(lambdaHome);
	const pA = poissonPmfTable(lambdaAway);
	if (!pH || !pA) return null;
	let win = 0;
	let draw = 0;
	let away = 0;
	for (let i = 0; i < pH.length; i += 1) {
		const ph = pH[i] as number;
		for (let j = 0; j < pA.length; j += 1) {
			const mass = ph * (pA[j] as number);
			const endDiff = scoreDiff + i - j;
			if (endDiff > 0) win += mass;
			else if (endDiff === 0) draw += mass;
			else away += mass;
		}
	}
	const total = win + draw + away;
	if (!Number.isFinite(total) || total <= 0) return null;
	return {
		pHomeWin: win / total,
		pDraw: draw / total,
		pAwayWin: away / total,
	};
}

export interface SviFitPoint {
	readonly k: number;
	readonly w: number;
}

export interface SviSliceFitResult {
	readonly params: SviSliceParams;
	readonly rmseW: number;
	readonly rmseVol: number;
	readonly durrlemanPassRate: number;
}

/**
 * Fit a raw SVI total-variance slice `(a, b, rho, m, sigma)` to observed `(k, w)`
 * points via multi-start coordinate descent subject to Lee (2004) wing bound
 * `b*(1+|rho|) <= 2`, positive vertex variance `wMin > 0`, and Durrleman penalty.
 */
export function fitRawSviSlice(
	points: readonly SviFitPoint[],
	tYears: number,
): SviSliceFitResult | null {
	if (points.length < 5 || !Number.isFinite(tYears) || tYears <= 0) return null;
	const meanW = points.reduce((acc, p) => acc + p.w, 0) / points.length;
	if (!Number.isFinite(meanW) || meanW <= 0) return null;

	const isValid = (p: SviSliceParams): boolean => {
		if (
			p.b < 0 ||
			Math.abs(p.rho) >= 0.99 ||
			p.sigma <= 0.005 ||
			p.b * (1 + Math.abs(p.rho)) > 2
		) {
			return false;
		}
		const wMin = sviVertexMinVariance(p);
		if (!Number.isFinite(wMin) || wMin <= 0) return false;
		return true;
	};

	const loss = (p: SviSliceParams): number => {
		if (!isValid(p)) return Number.POSITIVE_INFINITY;
		let sse = 0;
		for (const pt of points) {
			const dk = pt.k - p.m;
			const pred =
				p.a + p.b * (p.rho * dk + Math.sqrt(dk * dk + p.sigma * p.sigma));
			const err = pred - pt.w;
			sse += err * err;
			const g = sviDurrlemanG(pt.k, p);
			if (!Number.isFinite(g) || g < 0) sse += 0.01;
		}
		return sse / points.length;
	};

	const initSigma = 0.15;
	const initB = Math.min(0.5, meanW / 0.5);
	let best: SviSliceParams = {
		a: Math.max(1e-6, meanW - initB * initSigma),
		b: initB,
		rho: -0.1,
		m: 0,
		sigma: initSigma,
	};
	let bestLoss = loss(best);

	const starts: SviSliceParams[] = [
		best,
		{ a: 0.5 * meanW, b: Math.min(0.3, meanW), rho: -0.3, m: 0, sigma: 0.2 },
		{ a: 0.5 * meanW, b: Math.min(0.3, meanW), rho: 0.15, m: 0, sigma: 0.1 },
	];
	for (const s of starts) {
		const l = loss(s);
		if (l < bestLoss) {
			best = s;
			bestLoss = l;
		}
	}

	const steps = [
		{ a: 0.2 * meanW, b: 0.15, rho: 0.2, m: 0.1, sigma: 0.08 },
		{ a: 0.05 * meanW, b: 0.04, rho: 0.05, m: 0.03, sigma: 0.02 },
		{ a: 0.01 * meanW, b: 0.01, rho: 0.01, m: 0.008, sigma: 0.005 },
	];
	const keys = ["a", "b", "rho", "m", "sigma"] as const;
	for (const step of steps) {
		for (let iter = 0; iter < 8; iter += 1) {
			let improved = false;
			for (const key of keys) {
				const delta = step[key];
				for (const sign of [-1, 1]) {
					const cand: SviSliceParams = {
						...best,
						[key]: best[key] + sign * delta,
					};
					const l = loss(cand);
					if (l < bestLoss - 1e-14) {
						best = cand;
						bestLoss = l;
						improved = true;
					}
				}
			}
			if (!improved) break;
		}
	}
	if (!Number.isFinite(bestLoss)) return null;

	let passCount = 0;
	let sseClean = 0;
	let sseVol = 0;
	for (const pt of points) {
		const dk = pt.k - best.m;
		const pred =
			best.a +
			best.b * (best.rho * dk + Math.sqrt(dk * dk + best.sigma * best.sigma));
		sseClean += (pred - pt.w) ** 2;
		const obsIv = Math.sqrt(Math.max(0, pt.w) / Math.max(1e-9, tYears));
		const predIv = Math.sqrt(Math.max(0, pred) / Math.max(1e-9, tYears));
		sseVol += (predIv - obsIv) ** 2;
		const g = sviDurrlemanG(pt.k, best);
		if (Number.isFinite(g) && g >= 0) passCount += 1;
	}
	return {
		params: best,
		rmseW: Math.sqrt(sseClean / points.length),
		rmseVol: Math.sqrt(sseVol / points.length),
		durrlemanPassRate: passCount / points.length,
	};
}

export interface CryptoKlineBar {
	readonly openMs: number;
	readonly closeMs: number;
	readonly close: number;
}

export interface HourlyRealizedVarianceBar {
	readonly hourStartMs: number;
	readonly closeMs: number;
	readonly close: number;
	readonly rvSumSq: number;
	readonly barCount: number;
}

/**
 * Aggregate ordered spot kline bars into UTC hourly realized-variance buckets
 * using squared log returns (`sum(ln(close_t / close_{t-1})^2)`), skipping gaps
 * wider than 2 hours.
 */
export function aggregateKlinesToHourlyRv(
	bars: readonly CryptoKlineBar[],
): HourlyRealizedVarianceBar[] {
	if (bars.length < 2) return [];
	const byHour = new Map<
		number,
		{ closeMs: number; close: number; rvSumSq: number; barCount: number }
	>();
	for (let i = 1; i < bars.length; i += 1) {
		const prev = bars[i - 1] as CryptoKlineBar;
		const cur = bars[i] as CryptoKlineBar;
		if (prev.close <= 0 || cur.close <= 0) continue;
		if (
			cur.closeMs <= prev.closeMs ||
			cur.closeMs - prev.closeMs > 2 * HOUR_MS_MATH
		) {
			continue;
		}
		const lr = Math.log(cur.close / prev.close);
		if (!Number.isFinite(lr)) continue;
		const anchorMs =
			Number.isFinite(cur.openMs) && cur.openMs >= 0
				? cur.openMs
				: cur.closeMs - 1;
		const hourStartMs = Math.floor(anchorMs / HOUR_MS_MATH) * HOUR_MS_MATH;
		const existing = byHour.get(hourStartMs);
		if (!existing) {
			byHour.set(hourStartMs, {
				closeMs: cur.closeMs,
				close: cur.close,
				rvSumSq: lr * lr,
				barCount: 1,
			});
		} else {
			existing.rvSumSq += lr * lr;
			existing.barCount += 1;
			if (cur.closeMs >= existing.closeMs) {
				existing.closeMs = cur.closeMs;
				existing.close = cur.close;
			}
		}
	}
	return [...byHour.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([hourStartMs, v]) => ({ hourStartMs, ...v }));
}

/**
 * Compute annualized realized volatility from hourly realized-variance buckets.
 * Requires at least 10 hourly buckets; returns `null` otherwise.
 */
export function computeRealizedVolFromHourlyRv(
	hours: readonly HourlyRealizedVarianceBar[],
): number | null {
	if (hours.length < 10) return null;
	let sumSq = 0;
	for (const h of hours) sumSq += h.rvSumSq;
	const ann = Math.sqrt((sumSq / hours.length) * 365 * 24);
	return Number.isFinite(ann) && ann > 0 ? ann : null;
}
