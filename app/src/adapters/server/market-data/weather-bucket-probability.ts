// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/weather-bucket-probability`
 * Purpose: Pure deterministic conditional probability and dimensionless
 *   logit-space uncertainty estimator for Polymarket daily airport-METAR
 *   temperature bucket markets, combining NWP ensemble hourly trajectories
 *   with monotonic intraday routine METAR highs.
 * Scope: Pure TypeScript only. Zero I/O, zero clocks, zero randomness, zero
 *   planner imports. Imports only relative `./metar-weather-parser`.
 * Invariants:
 *   - UNKNOWN_REFUSES — missing METAR sensor liveness, day completion without
 *     any in-window routine METAR, empty/invalid model arrays, or truncated
 *     horizons return `null`.
 *   - WALL_CLOCK_OBSERVED_AT — `observedAtMs` is strictly
 *     `min(...activeModels.runAvailabilityTimeMs, latestMetarObsMs)`.
 *   - EQUAL_MODEL_WEIGHT — each active model receives weight `1 / K` so larger
 *     member counts do not dominate smaller ensembles.
 *   - LOGIT_UNIT_SIGMA — `sigmaModel` is dimensionless logit-space std dev
 *     clamped to `[0.04, 0.60]`, never raw temperature units.
 * Links: work/items/task.1791071409
 * @public
 */

import {
	roundTenthsToWhole,
	type WeatherBucketMarketSpec,
} from "./metar-weather-parser";

export const OPEN_METEO_ENSEMBLE_SOURCE_PREFIX = "open_meteo_ensemble";

export const DEFAULT_DRESSING_SIGMA_C = 1.0;
export const DEFAULT_MULTI_MODEL_BIAS_STEP_C = 0.5;
export const DEFAULT_SINGLE_MODEL_BIAS_STEP_C = 1.0;

const HOUR_MS = 3_600_000;
const P_STAR_MIN = 1e-4;
const P_STAR_MAX = 1 - 1e-4;
const SIGMA_MODEL_MIN = 0.04;
const SIGMA_MODEL_MAX = 0.6;
const LOGIT_PROB_MIN = 0.01;
const LOGIT_PROB_MAX = 0.99;

export type WeatherEnsembleModelId =
	| "gfs_seamless"
	| "ecmwf_ifs025"
	| "icon_seamless";

export interface WeatherEnsembleModelSeries {
	readonly modelId: WeatherEnsembleModelId;
	/** Epoch ms of model initialization (`last_run_initialisation_time * 1000`). */
	readonly runInitTimeMs: number;
	/** Epoch ms when Open-Meteo published this run (`last_run_availability_time * 1000`). */
	readonly runAvailabilityTimeMs: number;
	/** Sorted UTC epoch ms matching each member temperature array length. */
	readonly hourlyTimesMs: readonly number[];
	/** Array of ensemble members; each member is hourly °C aligned with `hourlyTimesMs`. */
	readonly membersC: readonly (readonly (number | null)[])[];
}

export interface WeatherBucketFairInput {
	readonly spec: WeatherBucketMarketSpec;
	readonly models: readonly WeatherEnsembleModelSeries[];
	/** Exact routine METAR high in tenths °C over `[dayStartUtcMs, dayEndUtcMs)`, or null if none yet. */
	readonly observedHighTenthsC: number | null;
	/** Latest routine METAR obsTime (ms) across station history (proves sensor liveness). */
	readonly latestMetarObsMs: number | null;
	/** Optional prior-days-only rolling station bias correction in °C (default 0). */
	readonly stationBiasC?: number;
	/** Optional dressing residual std dev in °C (uncalibrated prior default: 1.0 °C). */
	readonly dressingSigmaC?: number;
	/** Optional remaining-uncertainty shift in °C for logit `sigmaModel`. */
	readonly modelBiasStepC?: number;
}

export interface WeatherBucketFairEstimate {
	readonly pRaw: number;
	readonly pStar: number;
	readonly sigmaModel: number;
	readonly observedAtMs: number;
	readonly sourceId: string;
	readonly isEliminated: boolean;
	readonly isDayComplete: boolean;
	readonly remainingHourlySteps: number;
	readonly activeModels: readonly string[];
	readonly totalMembers: number;
}

interface PreparedModel {
	readonly modelId: WeatherEnsembleModelId;
	readonly runAvailabilityTimeMs: number;
	readonly memberCount: number;
	readonly selectedStepCount: number;
	readonly memberFutureMaxC: readonly number[];
}

function clamp(value: number, min: number, max: number): number {
	if (value < min) return min;
	if (value > max) return max;
	return value;
}

/** Deterministic Abramowitz-Stegun 7.1.26 error function (`|err| < 1.5e-7`). */
function erf(x: number): number {
	const sign = x < 0 ? -1 : 1;
	const absX = Math.abs(x);
	const t = 1 / (1 + 0.3275911 * absX);
	const poly =
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
			t +
			0.254829592) *
		t;
	return sign * (1 - poly * Math.exp(-absX * absX));
}

function standardNormalCdf(z: number): number {
	if (z === Number.NEGATIVE_INFINITY) return 0;
	if (z === Number.POSITIVE_INFINITY) return 1;
	return 0.5 * (1 + erf(z / Math.SQRT2));
}

function logitClip(p: number): number {
	const clipped = clamp(p, LOGIT_PROB_MIN, LOGIT_PROB_MAX);
	return Math.log(clipped / (1 - clipped));
}

function populationStd(values: readonly number[]): number {
	if (values.length < 2) return 0;
	let sum = 0;
	for (const v of values) sum += v;
	const mean = sum / values.length;
	let sq = 0;
	for (const v of values) {
		const d = v - mean;
		sq += d * d;
	}
	return Math.sqrt(sq / values.length);
}

function bucketBoundsC(spec: WeatherBucketMarketSpec): {
	readonly lowerC: number;
	readonly upperC: number;
} {
	if (spec.unit === "C") {
		return {
			lowerC:
				spec.minInclusive === null
					? Number.NEGATIVE_INFINITY
					: spec.minInclusive - 0.5,
			upperC:
				spec.maxInclusive === null
					? Number.POSITIVE_INFINITY
					: spec.maxInclusive + 0.5,
		};
	}
	return {
		lowerC:
			spec.minInclusive === null
				? Number.NEGATIVE_INFINITY
				: ((spec.minInclusive - 0.5 - 32) * 5) / 9,
		upperC:
			spec.maxInclusive === null
				? Number.POSITIVE_INFINITY
				: ((spec.maxInclusive + 0.5 - 32) * 5) / 9,
	};
}

function inBucketRange(
	value: number,
	minInclusive: number | null,
	maxInclusive: number | null,
): boolean {
	if (minInclusive !== null && value < minInclusive) return false;
	if (maxInclusive !== null && value > maxInclusive) return false;
	return true;
}

export function formatWeatherSourceId(activeModels: readonly string[]): string {
	const sorted = [...activeModels].sort();
	return `${OPEN_METEO_ENSEMBLE_SOURCE_PREFIX}:${sorted.join("+")}+awc_metar`;
}

function selectStepIndices(
	hourlyTimesMs: readonly number[],
	spec: WeatherBucketMarketSpec,
	latestMetarObsMs: number,
	cutoffMs: number,
): number[] | null {
	if (hourlyTimesMs.length === 0) return null;
	let maxTimeMs = Number.NEGATIVE_INFINITY;
	for (const t of hourlyTimesMs) {
		if (!Number.isFinite(t)) return null;
		if (t > maxTimeMs) maxTimeMs = t;
	}
	if (maxTimeMs < spec.dayEndUtcMs - HOUR_MS) {
		return null;
	}

	const isTomorrow = latestMetarObsMs < spec.dayStartUtcMs;
	const indices: number[] = [];
	for (let i = 0; i < hourlyTimesMs.length; i += 1) {
		const t = hourlyTimesMs[i] as number;
		const inFutureWindow = isTomorrow
			? t >= spec.dayStartUtcMs && t < spec.dayEndUtcMs
			: t > cutoffMs && t < spec.dayEndUtcMs;
		if (inFutureWindow) indices.push(i);
	}
	if (indices.length > 0) return indices;

	// Final-hour sub-hour tail: evaluate at the single final covering hourly step.
	if (spec.dayEndUtcMs - cutoffMs <= HOUR_MS) {
		let bestIdx = -1;
		let bestTime = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < hourlyTimesMs.length; i += 1) {
			const t = hourlyTimesMs[i] as number;
			if (t >= spec.dayStartUtcMs && t < spec.dayEndUtcMs && t > bestTime) {
				bestTime = t;
				bestIdx = i;
			}
		}
		if (bestIdx >= 0) return [bestIdx];
	}
	return null;
}

function mixtureCdf(
	memberFutureMaxC: readonly number[],
	boundC: number,
	biasC: number,
	dressingSigmaC: number,
): number {
	if (boundC === Number.NEGATIVE_INFINITY) return 0;
	if (boundC === Number.POSITIVE_INFINITY) return 1;
	let sum = 0;
	for (const maxC of memberFutureMaxC) {
		sum += standardNormalCdf((boundC - (maxC + biasC)) / dressingSigmaC);
	}
	return sum / memberFutureMaxC.length;
}

/**
 * Estimates the conditional probability `P(T_max ∈ bucket | T_obs, ensemble)`
 * and dimensionless logit-space `sigmaModel` for a Polymarket daily
 * airport-METAR weather bucket.
 */
export function computeWeatherBucketFair(
	input: WeatherBucketFairInput,
): WeatherBucketFairEstimate | null {
	const { spec, models, observedHighTenthsC, latestMetarObsMs } = input;
	if (
		!Number.isFinite(spec.dayStartUtcMs) ||
		!Number.isFinite(spec.dayEndUtcMs) ||
		spec.dayEndUtcMs <= spec.dayStartUtcMs
	) {
		return null;
	}
	if (spec.minInclusive === null && spec.maxInclusive === null) return null;
	if (
		spec.minInclusive !== null &&
		spec.maxInclusive !== null &&
		(!Number.isFinite(spec.minInclusive) ||
			!Number.isFinite(spec.maxInclusive) ||
			spec.minInclusive > spec.maxInclusive)
	) {
		return null;
	}
	if (
		(spec.minInclusive !== null && !Number.isFinite(spec.minInclusive)) ||
		(spec.maxInclusive !== null && !Number.isFinite(spec.maxInclusive))
	) {
		return null;
	}
	if (latestMetarObsMs === null || !Number.isFinite(latestMetarObsMs)) {
		return null;
	}
	if (observedHighTenthsC !== null && !Number.isFinite(observedHighTenthsC)) {
		return null;
	}
	if (models.length === 0) return null;

	const stationBiasC = input.stationBiasC ?? 0;
	const dressingSigmaC = input.dressingSigmaC ?? DEFAULT_DRESSING_SIGMA_C;
	if (
		!Number.isFinite(stationBiasC) ||
		!Number.isFinite(dressingSigmaC) ||
		dressingSigmaC <= 0
	) {
		return null;
	}
	if (
		input.modelBiasStepC !== undefined &&
		(!Number.isFinite(input.modelBiasStepC) || input.modelBiasStepC < 0)
	) {
		return null;
	}

	const observedHigh =
		observedHighTenthsC === null
			? null
			: roundTenthsToWhole(observedHighTenthsC, spec.unit);
	const isEliminated =
		observedHigh !== null &&
		spec.maxInclusive !== null &&
		observedHigh > spec.maxInclusive;
	const isDayComplete = latestMetarObsMs >= spec.dayEndUtcMs;
	const cutoffMs = Math.max(spec.dayStartUtcMs, latestMetarObsMs);

	if (isDayComplete && observedHigh === null) {
		return null;
	}

	const activeModels: PreparedModel[] = [];
	for (const model of models) {
		if (
			!Number.isFinite(model.runInitTimeMs) ||
			!Number.isFinite(model.runAvailabilityTimeMs)
		) {
			return null;
		}
		if (isDayComplete) {
			if (model.hourlyTimesMs.length === 0) continue;
			let memberCount = 0;
			for (const member of model.membersC) {
				if (member.length === model.hourlyTimesMs.length) {
					memberCount += 1;
				}
			}
			if (memberCount === 0) continue;
			activeModels.push({
				modelId: model.modelId,
				runAvailabilityTimeMs: model.runAvailabilityTimeMs,
				memberCount,
				selectedStepCount: 0,
				memberFutureMaxC: [],
			});
			continue;
		}

		const indices = selectStepIndices(
			model.hourlyTimesMs,
			spec,
			latestMetarObsMs,
			cutoffMs,
		);
		if (indices === null) return null;

		const memberFutureMaxC: number[] = [];
		for (const member of model.membersC) {
			if (member.length !== model.hourlyTimesMs.length) continue;
			let maxVal = Number.NEGATIVE_INFINITY;
			let valid = true;
			for (const idx of indices) {
				const temp = member[idx];
				if (typeof temp !== "number" || !Number.isFinite(temp)) {
					valid = false;
					break;
				}
				if (temp > maxVal) maxVal = temp;
			}
			if (valid && maxVal !== Number.NEGATIVE_INFINITY) {
				memberFutureMaxC.push(maxVal);
			}
		}
		if (memberFutureMaxC.length === 0) continue;
		activeModels.push({
			modelId: model.modelId,
			runAvailabilityTimeMs: model.runAvailabilityTimeMs,
			memberCount: memberFutureMaxC.length,
			selectedStepCount: indices.length,
			memberFutureMaxC,
		});
	}

	if (activeModels.length === 0) return null;

	const activeModelNames = activeModels.map((m) => m.modelId).sort();
	const totalMembers = activeModels.reduce((sum, m) => sum + m.memberCount, 0);
	const observedAtMs = Math.min(
		...activeModels.map((m) => m.runAvailabilityTimeMs),
		latestMetarObsMs,
	);
	const sourceId = formatWeatherSourceId(activeModelNames);

	if (isEliminated) {
		const remainingHourlySteps = isDayComplete
			? 0
			: Math.min(...activeModels.map((m) => m.selectedStepCount));
		return {
			pRaw: 0,
			pStar: P_STAR_MIN,
			sigmaModel: SIGMA_MODEL_MIN,
			observedAtMs,
			sourceId,
			isEliminated: true,
			isDayComplete,
			remainingHourlySteps,
			activeModels: activeModelNames,
			totalMembers,
		};
	}

	if (isDayComplete) {
		const pRaw = inBucketRange(
			observedHigh as number,
			spec.minInclusive,
			spec.maxInclusive,
		)
			? 1
			: 0;
		return {
			pRaw,
			pStar: clamp(pRaw, P_STAR_MIN, P_STAR_MAX),
			sigmaModel: SIGMA_MODEL_MIN,
			observedAtMs,
			sourceId,
			isEliminated: false,
			isDayComplete: true,
			remainingHourlySteps: 0,
			activeModels: activeModelNames,
			totalMembers,
		};
	}

	const { lowerC, upperC } = bucketBoundsC(spec);
	const lowerSatisfied =
		spec.minInclusive === null ||
		(observedHigh !== null && observedHigh >= spec.minInclusive);
	const modelBucketProb = (model: PreparedModel, biasC: number): number => {
		const cL = lowerSatisfied
			? 0
			: mixtureCdf(model.memberFutureMaxC, lowerC, biasC, dressingSigmaC);
		const cU =
			spec.maxInclusive === null
				? 1
				: mixtureCdf(model.memberFutureMaxC, upperC, biasC, dressingSigmaC);
		return clamp(cU - cL, 0, 1);
	};

	const modelProbs = activeModels.map((m) => modelBucketProb(m, stationBiasC));
	let probSum = 0;
	for (const p of modelProbs) probSum += p;
	const pRaw = clamp(probSum / activeModels.length, 0, 1);

	const biasStepC =
		input.modelBiasStepC ??
		(activeModels.length >= 2
			? DEFAULT_MULTI_MODEL_BIAS_STEP_C
			: DEFAULT_SINGLE_MODEL_BIAS_STEP_C);
	let plusSum = 0;
	let minusSum = 0;
	for (const m of activeModels) {
		plusSum += modelBucketProb(m, stationBiasC + biasStepC);
		minusSum += modelBucketProb(m, stationBiasC - biasStepC);
	}
	const pPlus = clamp(plusSum / activeModels.length, 0, 1);
	const pMinus = clamp(minusSum / activeModels.length, 0, 1);

	const sModels =
		activeModels.length >= 2 ? populationStd(modelProbs.map(logitClip)) : 0;
	const sBias = 0.5 * Math.abs(logitClip(pPlus) - logitClip(pMinus));
	const sigmaModel = clamp(
		Math.hypot(sModels, sBias),
		SIGMA_MODEL_MIN,
		SIGMA_MODEL_MAX,
	);

	return {
		pRaw,
		pStar: clamp(pRaw, P_STAR_MIN, P_STAR_MAX),
		sigmaModel,
		observedAtMs,
		sourceId,
		isEliminated: false,
		isDayComplete: false,
		remainingHourlySteps: Math.min(
			...activeModels.map((m) => m.selectedStepCount),
		),
		activeModels: activeModelNames,
		totalMembers,
	};
}
