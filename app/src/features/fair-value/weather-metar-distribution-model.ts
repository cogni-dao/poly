// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/fair-value/weather-metar-distribution-model`
 * Purpose: Pure causal daily-high weather probability model unifying routine METAR
 *   observations (exact `>5.0C` glitch filter, integer half-up rounding, `SPECI`
 *   exclusion) with a continuous 2-component Gaussian-mixture remaining-max CDF
 *   `M_day = max(H_t, M_rem)` so contiguous integer brackets sum to exactly `1`,
 *   eliminated brackets return `0`, and post-peak locks carry an honest rewarm tail.
 * Scope: Zero I/O, zero `node:*`, zero clocks, relative `./` imports only.
 * Side-effects: none.
 * Links: work/items/story.5074, work/items/story.5073,
 *   https://poly.cognidao.org/knowledge/fair-value-models
 * @public
 */

import {
	buildFairValueEstimate,
	buildFairValueRefusal,
	type FairValueModel,
	type FairValueResult,
	validateCausalTimestamp,
} from "./contract";
import { normCdf } from "./math";

export const WEATHER_METAR_MODEL_ID = "weather-metar-distribution" as const;
export const WEATHER_METAR_MODEL_SEMVER = "1.0.0" as const;
export const WEATHER_METAR_STATE_SCHEMA = "weather-metar-state" as const;

const DAY_MS = 86_400_000;
const GLITCH_JUMP_TENTHS_C = 50;

export type WeatherTempUnit = "C" | "F";

export interface WeatherMetarObservation {
	readonly obsAtMs: number;
	readonly tempC: number;
	readonly isSpeci: boolean;
}

export interface WeatherSynopticForecast {
	/** Forecast daily high in the market's native `unit` (`C` or `F`). */
	readonly forecastHigh: number;
	/** Forecast 1-sigma uncertainty in the market's native `unit` (`C` or `F`). */
	readonly forecastSigma: number;
	readonly issuedAtMs: number;
}

export interface WeatherMetarState {
	readonly unit: WeatherTempUnit;
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly stationUtcOffsetMin: number;
	readonly metarObs: readonly WeatherMetarObservation[];
	readonly metarReceiptAtMs: number;
	readonly forecast?: WeatherSynopticForecast | null;
	readonly asOfMs: number;
}

export interface WeatherMetarParams {
	readonly maxMetarAgeMs: number;
	readonly maxForecastAgeMs: number;
	readonly morningStartHour: number;
	readonly peakLocalHour: number;
	readonly postPeakMinLocalHour: number;
	readonly postPeakMinHoursSinceHigh: number;
	readonly postPeakMinDropC: number;
	readonly postPeakMinDropF: number;
	readonly defaultRemainingSigmaC: number;
	readonly defaultRemainingSigmaF: number;
	readonly minRemainingSigmaC: number;
	readonly minRemainingSigmaF: number;
	readonly expectedMorningWarmingC: number;
	readonly expectedMorningWarmingF: number;
	readonly coolingDecayRate: number;
	/** Honest residual probability weight for unexpected late rewarm/discrepancy. */
	readonly rewarmTailProb: number;
	/** Shift above observed continuous high in native `unit` for rewarm tail. */
	readonly rewarmTailShiftC: number;
	readonly rewarmTailShiftF: number;
	readonly rewarmTailSigmaC: number;
	readonly rewarmTailSigmaF: number;
}

export const DEFAULT_WEATHER_METAR_PARAMS: WeatherMetarParams = Object.freeze({
	maxMetarAgeMs: 4_200_000,
	maxForecastAgeMs: 21_600_000,
	morningStartHour: 7,
	peakLocalHour: 15,
	postPeakMinLocalHour: 14,
	postPeakMinHoursSinceHigh: 1.5,
	postPeakMinDropC: 1,
	postPeakMinDropF: 2,
	defaultRemainingSigmaC: 2.2,
	defaultRemainingSigmaF: 4,
	minRemainingSigmaC: 0.25,
	minRemainingSigmaF: 0.45,
	expectedMorningWarmingC: 3,
	expectedMorningWarmingF: 5.4,
	coolingDecayRate: 0.55,
	rewarmTailProb: 0.02,
	rewarmTailShiftC: 0.5,
	rewarmTailShiftF: 1,
	rewarmTailSigmaC: 1,
	rewarmTailSigmaF: 1.8,
});

interface DerivedMetarHigh {
	readonly routineObsCount: number;
	readonly latestRoutineObsAtMs: number;
	readonly acceptedHighTenthsC: number;
	readonly acceptedHighObsAtMs: number;
	readonly latestTenthsC: number;
	readonly observedHighWhole: number;
	readonly observedHighContinuous: number;
	readonly latestContinuous: number;
	readonly localHour: number;
}

function normalizeZero(n: number): number {
	return n === 0 ? 0 : n;
}

function roundTenthsToWhole(tenthsC: number, unit: WeatherTempUnit): number {
	const intTenths = Math.trunc(tenthsC);
	if (unit === "C") {
		return normalizeZero(Math.floor((intTenths + 5) / 10));
	}
	return normalizeZero(Math.floor((intTenths * 9 + 1600 + 25) / 50));
}

function tenthsCToContinuous(tenthsC: number, unit: WeatherTempUnit): number {
	if (unit === "C") return tenthsC / 10;
	return (tenthsC * 9) / 50 + 32;
}

function computeLocalHour(utcMs: number, offsetMin: number): number {
	const shifted = utcMs + offsetMin * 60_000;
	const msInDay = ((shifted % DAY_MS) + DAY_MS) % DAY_MS;
	return normalizeZero(msInDay / 3_600_000);
}

function areParamsValid(p: WeatherMetarParams): boolean {
	return (
		Number.isFinite(p.maxMetarAgeMs) &&
		p.maxMetarAgeMs >= 0 &&
		Number.isFinite(p.maxForecastAgeMs) &&
		p.maxForecastAgeMs >= 0 &&
		Number.isFinite(p.morningStartHour) &&
		Number.isFinite(p.peakLocalHour) &&
		p.peakLocalHour > p.morningStartHour &&
		p.peakLocalHour <= 23 &&
		Number.isFinite(p.postPeakMinLocalHour) &&
		p.postPeakMinLocalHour >= 0 &&
		p.postPeakMinLocalHour <= 23 &&
		Number.isFinite(p.postPeakMinHoursSinceHigh) &&
		p.postPeakMinHoursSinceHigh >= 0 &&
		Number.isFinite(p.postPeakMinDropC) &&
		p.postPeakMinDropC > 0 &&
		Number.isFinite(p.postPeakMinDropF) &&
		p.postPeakMinDropF > 0 &&
		Number.isFinite(p.defaultRemainingSigmaC) &&
		p.defaultRemainingSigmaC > 0 &&
		Number.isFinite(p.defaultRemainingSigmaF) &&
		p.defaultRemainingSigmaF > 0 &&
		Number.isFinite(p.minRemainingSigmaC) &&
		p.minRemainingSigmaC > 0 &&
		Number.isFinite(p.minRemainingSigmaF) &&
		p.minRemainingSigmaF > 0 &&
		Number.isFinite(p.expectedMorningWarmingC) &&
		p.expectedMorningWarmingC >= 0 &&
		Number.isFinite(p.expectedMorningWarmingF) &&
		p.expectedMorningWarmingF >= 0 &&
		Number.isFinite(p.coolingDecayRate) &&
		p.coolingDecayRate >= 0 &&
		Number.isFinite(p.rewarmTailProb) &&
		p.rewarmTailProb >= 0 &&
		p.rewarmTailProb < 0.5 &&
		Number.isFinite(p.rewarmTailShiftC) &&
		p.rewarmTailShiftC >= 0 &&
		Number.isFinite(p.rewarmTailShiftF) &&
		p.rewarmTailShiftF >= 0 &&
		Number.isFinite(p.rewarmTailSigmaC) &&
		p.rewarmTailSigmaC > 0 &&
		Number.isFinite(p.rewarmTailSigmaF) &&
		p.rewarmTailSigmaF > 0
	);
}

function fail(
	reason: Parameters<typeof buildFairValueRefusal>[0]["reason"],
	detail: string,
	asOfMs: number,
): FairValueResult {
	return buildFairValueRefusal({
		modelId: WEATHER_METAR_MODEL_ID,
		modelSemver: WEATHER_METAR_MODEL_SEMVER,
		vertical: "weather",
		reason,
		detail,
		asOfMs,
	});
}

function deriveRoutineHigh(
	obsList: readonly WeatherMetarObservation[],
	unit: WeatherTempUnit,
	stationUtcOffsetMin: number,
): DerivedMetarHigh | null {
	const byObsAtMs = new Map<number, number>();
	for (const obs of obsList) {
		if (obs.isSpeci) continue;
		const tenthsC = normalizeZero(Math.round(obs.tempC * 10));
		const prev = byObsAtMs.get(obs.obsAtMs);
		if (prev === undefined || tenthsC < prev) {
			byObsAtMs.set(obs.obsAtMs, tenthsC);
		}
	}
	const routine = [...byObsAtMs.entries()]
		.map(([obsAtMs, tenthsC]) => ({ obsAtMs, tenthsC }))
		.sort((a, b) => a.obsAtMs - b.obsAtMs);
	if (routine.length === 0) return null;

	let hasAccepted = false;
	let acceptedHighTenthsC = 0;
	let acceptedHighObsAtMs = 0;
	let lastAcceptedObsAtMs = 0;
	let lastAcceptedTenthsC = 0;
	let pendingJump: {
		readonly obsAtMs: number;
		readonly tenthsC: number;
	} | null = null;
	let routineObsCount = 0;

	for (const cur of routine) {
		if (pendingJump !== null) {
			if (cur.tenthsC >= pendingJump.tenthsC - GLITCH_JUMP_TENTHS_C) {
				if (!hasAccepted || pendingJump.tenthsC > acceptedHighTenthsC) {
					acceptedHighTenthsC = pendingJump.tenthsC;
					acceptedHighObsAtMs = pendingJump.obsAtMs;
				}
				hasAccepted = true;
			}
			pendingJump = null;
		}
		if (
			!hasAccepted ||
			cur.tenthsC <= acceptedHighTenthsC + GLITCH_JUMP_TENTHS_C
		) {
			if (!hasAccepted || cur.tenthsC > acceptedHighTenthsC) {
				acceptedHighTenthsC = cur.tenthsC;
				acceptedHighObsAtMs = cur.obsAtMs;
			}
			hasAccepted = true;
			lastAcceptedObsAtMs = cur.obsAtMs;
			lastAcceptedTenthsC = cur.tenthsC;
			routineObsCount += 1;
		} else {
			pendingJump = cur;
		}
	}

	if (!hasAccepted || routineObsCount === 0) return null;
	return {
		routineObsCount,
		latestRoutineObsAtMs: lastAcceptedObsAtMs,
		acceptedHighTenthsC,
		acceptedHighObsAtMs,
		latestTenthsC: lastAcceptedTenthsC,
		observedHighWhole: roundTenthsToWhole(acceptedHighTenthsC, unit),
		observedHighContinuous: tenthsCToContinuous(acceptedHighTenthsC, unit),
		latestContinuous: tenthsCToContinuous(lastAcceptedTenthsC, unit),
		localHour: computeLocalHour(lastAcceptedObsAtMs, stationUtcOffsetMin),
	};
}

/** Evaluate pure causal daily-max weather bracket probability `p*(S_t)`. */
export function evaluateWeatherMetarDistributionFairValue(
	state: WeatherMetarState,
	params: WeatherMetarParams = DEFAULT_WEATHER_METAR_PARAMS,
): FairValueResult {
	if (!areParamsValid(params)) {
		return fail("invalid_params", "invalid_weather_model_params", state.asOfMs);
	}
	if (!Number.isFinite(state.asOfMs)) {
		return fail("invalid_state", "non_finite_as_of", state.asOfMs);
	}
	if (state.unit !== "C" && state.unit !== "F") {
		return fail("invalid_state", "invalid_temp_unit", state.asOfMs);
	}
	if (
		!Number.isInteger(state.stationUtcOffsetMin) ||
		state.stationUtcOffsetMin < -720 ||
		state.stationUtcOffsetMin > 840
	) {
		return fail("invalid_state", "invalid_utc_offset", state.asOfMs);
	}
	if (
		state.bracketMinInclusive !== null &&
		!Number.isFinite(state.bracketMinInclusive)
	) {
		return fail("invalid_state", "invalid_bracket_min", state.asOfMs);
	}
	if (
		state.bracketMaxInclusive !== null &&
		!Number.isFinite(state.bracketMaxInclusive)
	) {
		return fail("invalid_state", "invalid_bracket_max", state.asOfMs);
	}
	if (
		state.bracketMinInclusive !== null &&
		state.bracketMaxInclusive !== null &&
		state.bracketMinInclusive > state.bracketMaxInclusive
	) {
		return fail("invalid_state", "inverted_bracket_bounds", state.asOfMs);
	}
	if (state.metarObs.length === 0) {
		return fail("insufficient_history", "empty_metar_obs", state.asOfMs);
	}
	for (const obs of state.metarObs) {
		if (
			!Number.isFinite(obs.obsAtMs) ||
			obs.obsAtMs < 0 ||
			!Number.isFinite(obs.tempC)
		) {
			return fail("invalid_state", "invalid_metar_observation", state.asOfMs);
		}
		if (obs.obsAtMs > state.asOfMs) {
			return fail(
				"future_observation_leak",
				"metar_obs_after_as_of",
				state.asOfMs,
			);
		}
	}
	const receiptCheck = validateCausalTimestamp(
		state.metarReceiptAtMs,
		state.asOfMs,
		params.maxMetarAgeMs,
		"metar_receipt",
	);
	if (!receiptCheck.ok) {
		return fail(receiptCheck.reason, receiptCheck.detail, state.asOfMs);
	}

	let forecast: WeatherSynopticForecast | null = null;
	if (state.forecast !== undefined && state.forecast !== null) {
		if (
			!Number.isFinite(state.forecast.forecastHigh) ||
			!Number.isFinite(state.forecast.forecastSigma) ||
			state.forecast.forecastSigma <= 0
		) {
			return fail("invalid_state", "invalid_synoptic_forecast", state.asOfMs);
		}
		const fcCheck = validateCausalTimestamp(
			state.forecast.issuedAtMs,
			state.asOfMs,
			params.maxForecastAgeMs,
			"forecast",
		);
		if (!fcCheck.ok) {
			return fail(fcCheck.reason, fcCheck.detail, state.asOfMs);
		}
		forecast = state.forecast;
	}

	const derived = deriveRoutineHigh(
		state.metarObs,
		state.unit,
		state.stationUtcOffsetMin,
	);
	if (derived === null) {
		return fail("insufficient_history", "no_routine_metar_obs", state.asOfMs);
	}
	const routineCheck = validateCausalTimestamp(
		derived.latestRoutineObsAtMs,
		state.asOfMs,
		params.maxMetarAgeMs,
		"latest_routine_metar",
	);
	if (!routineCheck.ok) {
		return fail(routineCheck.reason, routineCheck.detail, state.asOfMs);
	}

	const isC = state.unit === "C";
	const minDrop = isC ? params.postPeakMinDropC : params.postPeakMinDropF;
	const defaultSigma = isC
		? params.defaultRemainingSigmaC
		: params.defaultRemainingSigmaF;
	const minSigma = isC ? params.minRemainingSigmaC : params.minRemainingSigmaF;
	const expectedWarming = isC
		? params.expectedMorningWarmingC
		: params.expectedMorningWarmingF;
	const tailShift = isC ? params.rewarmTailShiftC : params.rewarmTailShiftF;
	const tailSigma = isC ? params.rewarmTailSigmaC : params.rewarmTailSigmaF;

	let diurnalFactor: number;
	if (derived.localHour <= params.morningStartHour) {
		diurnalFactor = 1;
	} else if (derived.localHour < params.peakLocalHour) {
		const frac =
			(derived.localHour - params.morningStartHour) /
			(params.peakLocalHour - params.morningStartHour);
		diurnalFactor = 1 - 0.55 * frac;
	} else {
		diurnalFactor = Math.max(
			0.05,
			0.45 * Math.exp(-0.45 * (derived.localHour - params.peakLocalHour)),
		);
	}

	const tempDrop = Math.max(
		0,
		derived.observedHighContinuous - derived.latestContinuous,
	);
	const hoursSinceHigh = Math.max(
		0,
		(derived.latestRoutineObsAtMs - derived.acceptedHighObsAtMs) / 3_600_000,
	);
	const postPeakCooling =
		derived.localHour >= params.postPeakMinLocalHour &&
		hoursSinceHigh >= params.postPeakMinHoursSinceHigh &&
		tempDrop >= minDrop;
	const coolingScore = postPeakCooling
		? hoursSinceHigh * (tempDrop / minDrop)
		: 0;

	const baseSigma = forecast ? forecast.forecastSigma : defaultSigma;
	const coolingDecay = postPeakCooling
		? Math.exp(-params.coolingDecayRate * coolingScore)
		: 1;
	const sigmaRem = Math.max(
		minSigma,
		baseSigma * Math.sqrt(diurnalFactor) * coolingDecay,
	);
	const metarMuRem = derived.latestContinuous + expectedWarming * diurnalFactor;
	const forecastWeight = forecast
		? postPeakCooling
			? diurnalFactor * coolingDecay
			: Math.min(1, Math.max(0.25, diurnalFactor))
		: 0;
	const effectiveForecastHigh = forecast
		? postPeakCooling
			? Math.min(
					forecast.forecastHigh,
					derived.observedHighContinuous +
						expectedWarming * diurnalFactor * coolingDecay,
				)
			: forecast.forecastHigh
		: metarMuRem;
	const muRem = forecast
		? forecastWeight * effectiveForecastHigh + (1 - forecastWeight) * metarMuRem
		: metarMuRem;
	const tailMean = derived.observedHighContinuous + tailShift;
	const wTail = params.rewarmTailProb;
	const cut = derived.observedHighWhole - 0.5;

	const dailyMaxCdf = (x: number): number => {
		if (x === Number.NEGATIVE_INFINITY) return 0;
		if (x === Number.POSITIVE_INFINITY) return 1;
		if (x <= cut) return 0;
		const mainCdf = normCdf((x - muRem) / sigmaRem);
		const tailCdf = normCdf((x - tailMean) / tailSigma);
		return (1 - wTail) * mainCdf + wTail * tailCdf;
	};

	const lower =
		state.bracketMinInclusive === null
			? Number.NEGATIVE_INFINITY
			: state.bracketMinInclusive - 0.5;
	const upper =
		state.bracketMaxInclusive === null
			? Number.POSITIVE_INFINITY
			: state.bracketMaxInclusive + 0.5;

	const pStar = Math.max(
		0,
		Math.min(1, dailyMaxCdf(upper) - dailyMaxCdf(lower)),
	);
	const eliminated =
		state.bracketMaxInclusive !== null &&
		derived.observedHighWhole > state.bracketMaxInclusive;
	const regime = eliminated
		? "eliminated_below_observed_high"
		: postPeakCooling
			? "post_peak_cooling_lock"
			: forecast
				? "synoptic_diurnal_blend"
				: "metar_diurnal_only";

	const uncertaintyProb = eliminated
		? 0
		: Math.min(0.5, wTail + (postPeakCooling ? 0.01 : 0.04 * diurnalFactor));
	const observedAtMs = forecast
		? Math.min(state.metarReceiptAtMs, forecast.issuedAtMs)
		: state.metarReceiptAtMs;

	return buildFairValueEstimate({
		modelId: WEATHER_METAR_MODEL_ID,
		modelSemver: WEATHER_METAR_MODEL_SEMVER,
		vertical: "weather",
		pStar,
		uncertaintyProb,
		sigmaLogit: null,
		observedAtMs,
		asOfMs: state.asOfMs,
		sourceId: forecast
			? "fair_value:weather_metar_synoptic"
			: "fair_value:weather_metar_only",
		regime,
		diagnostics: {
			unit: state.unit,
			routineObsCount: derived.routineObsCount,
			observedHighWhole: derived.observedHighWhole,
			observedHighContinuous: Number(derived.observedHighContinuous.toFixed(2)),
			latestContinuous: Number(derived.latestContinuous.toFixed(2)),
			localHour: Number(derived.localHour.toFixed(2)),
			diurnalFactor: Number(diurnalFactor.toFixed(4)),
			postPeakCooling,
			forecastWeight: Number(forecastWeight.toFixed(4)),
			muRem: Number(muRem.toFixed(3)),
			sigmaRem: Number(sigmaRem.toFixed(3)),
			rewarmTailProb: wTail,
			eliminated,
			issuedAtMs: state.asOfMs,
			forecastIssuedAtMs: forecast ? forecast.issuedAtMs : null,
			metarReceiptAtMs: state.metarReceiptAtMs,
			latestRoutineObsAtMs: derived.latestRoutineObsAtMs,
		},
	});
}

export const weatherMetarDistributionFairValueModel: FairValueModel<
	WeatherMetarState,
	WeatherMetarParams
> = Object.freeze({
	modelId: WEATHER_METAR_MODEL_ID,
	modelSemver: WEATHER_METAR_MODEL_SEMVER,
	vertical: "weather",
	stateSchemaVersion: WEATHER_METAR_STATE_SCHEMA,
	defaultParams: DEFAULT_WEATHER_METAR_PARAMS,
	evaluate: evaluateWeatherMetarDistributionFairValue,
});
