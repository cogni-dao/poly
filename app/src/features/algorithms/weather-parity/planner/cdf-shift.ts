// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/planner/cdf-shift`
 * Purpose: Pure continuous shifted-CDF builder and evaluator over exact-ICAO
 *   Fahrenheit reference temperature bracket ladders.
 * Scope: Pure. Zero external imports, zero I/O, zero clocks.
 * Invariants:
 *   - FAHRENHEIT_ONLY — refuses any unit other than `"F"`.
 *   - CONTIGUOUS_INTERIOR — rejects overlapping, inverted, or gapped interior
 *     brackets and misaligned open tails (`null`).
 *   - NO_HALF_SPREAD_FALLBACK — requires finite `halfSpread` in `[0, 1]` on
 *     the exact matched reference bracket, or on every overlapping reference
 *     bracket (returning their conservative `max`) for parity-offset grids;
 *     returns `null` when unmatched, invalid, or missing and never substitutes
 *     `0.01`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077
 * @public
 */

const EPS = 1e-9;
export const DEFAULT_CDF_TAIL_TAU_F = 1.5;
export const CDF_RAW_SUM_MIN = 0.75;
export const CDF_RAW_SUM_MAX = 1.35;
export const CDF_MIN_VALID_BRACKETS = 3;
export const PROB_CLAMP_MIN = 0.001;
export const PROB_CLAMP_MAX = 0.999;

export interface WeatherParityLadderBracket {
	readonly lo: number | null;
	readonly hi: number | null;
	readonly mid: number;
	readonly halfSpread: number | null;
}

export interface WeatherParityCdf {
	readonly unit: "F";
	readonly tailTauF: number;
	readonly rawSum: number;
	readonly pLow: number;
	readonly pHigh: number;
	readonly knotsX: readonly number[];
	readonly knotsF: readonly number[];
}

/**
 * Builds a normalized piecewise-linear CDF with exponential tails from a
 * Fahrenheit bracket ladder. Filters finite `mid >= 0` first, then enforces
 * `>= 3` brackets, `rawSum` in `[0.75, 1.35]`, `>= 1` interior bracket, and
 * strict non-overlapping, non-inverted, contiguous bracket boundaries.
 */
export function buildKalshiCdf(args: {
	readonly unit: string;
	readonly brackets: readonly WeatherParityLadderBracket[];
	readonly tailTauF?: number | undefined;
}): WeatherParityCdf | null {
	if (args.unit !== "F") return null;
	const tailTauF = args.tailTauF ?? DEFAULT_CDF_TAIL_TAU_F;
	if (!Number.isFinite(tailTauF) || tailTauF <= 0) return null;

	const filtered = args.brackets.filter(
		(bracket) => Number.isFinite(bracket.mid) && bracket.mid >= 0,
	);
	if (filtered.length < CDF_MIN_VALID_BRACKETS) return null;

	let rawSum = 0;
	for (const bracket of filtered) {
		rawSum += bracket.mid;
	}
	if (
		!Number.isFinite(rawSum) ||
		rawSum < CDF_RAW_SUM_MIN - EPS ||
		rawSum > CDF_RAW_SUM_MAX + EPS
	) {
		return null;
	}

	const lowTails: WeatherParityLadderBracket[] = [];
	const highTails: WeatherParityLadderBracket[] = [];
	const interior: Array<{ lo: number; hi: number; mid: number }> = [];

	for (const bracket of filtered) {
		const { lo, hi, mid } = bracket;
		if (lo === null && hi === null) return null;
		if (lo !== null && !Number.isFinite(lo)) return null;
		if (hi !== null && !Number.isFinite(hi)) return null;
		if (lo !== null && hi !== null) {
			if (hi < lo) return null;
			interior.push({ lo, hi, mid });
		} else if (lo === null && hi !== null) {
			lowTails.push(bracket);
		} else {
			highTails.push(bracket);
		}
	}

	if (interior.length < 1) return null;
	if (lowTails.length > 1 || highTails.length > 1) return null;

	interior.sort((a, b) => a.lo - b.lo || a.hi - b.hi);

	for (let i = 1; i < interior.length; i += 1) {
		const prev = interior[i - 1] as { lo: number; hi: number; mid: number };
		const curr = interior[i] as { lo: number; hi: number; mid: number };
		if (curr.lo <= prev.hi + EPS) return null;
		if (Math.abs(curr.lo - 0.5 - (prev.hi + 0.5)) > EPS) return null;
	}

	const firstInterior = interior[0] as { lo: number; hi: number; mid: number };
	const lastInterior = interior[interior.length - 1] as {
		lo: number;
		hi: number;
		mid: number;
	};

	const lowTail = lowTails[0];
	if (lowTail !== undefined) {
		const lowHi = lowTail.hi as number;
		if (Math.abs(firstInterior.lo - 0.5 - (lowHi + 0.5)) > EPS) return null;
	}

	const highTail = highTails[0];
	if (highTail !== undefined) {
		const highLo = highTail.lo as number;
		if (Math.abs(highLo - 0.5 - (lastInterior.hi + 0.5)) > EPS) return null;
	}

	const pLow = lowTail !== undefined ? lowTail.mid / rawSum : 0;
	const pHigh = highTail !== undefined ? highTail.mid / rawSum : 0;

	const knotsX: number[] = [firstInterior.lo - 0.5];
	const knotsF: number[] = [pLow];
	let cumulative = pLow;
	for (const bracket of interior) {
		cumulative += bracket.mid / rawSum;
		knotsX.push(bracket.hi + 0.5);
		knotsF.push(Math.min(1, Math.max(0, cumulative)));
	}

	return {
		unit: "F",
		tailTauF,
		rawSum,
		pLow,
		pHigh,
		knotsX,
		knotsF,
	};
}

/** Evaluates a built piecewise-linear + exponential-tail CDF at `x` (°F). */
export function evalCdf(cdf: WeatherParityCdf, x: number): number {
	const x0 = cdf.knotsX[0] as number;
	const lastIndex = cdf.knotsX.length - 1;
	const xLast = cdf.knotsX[lastIndex] as number;
	if (x <= x0) {
		return cdf.pLow * Math.exp((x - x0) / cdf.tailTauF);
	}
	if (x >= xLast) {
		return 1 - cdf.pHigh * Math.exp(-(x - xLast) / cdf.tailTauF);
	}
	for (let i = 0; i < lastIndex; i += 1) {
		const leftX = cdf.knotsX[i] as number;
		const rightX = cdf.knotsX[i + 1] as number;
		if (x <= rightX) {
			const leftF = cdf.knotsF[i] as number;
			const rightF = cdf.knotsF[i + 1] as number;
			const span = rightX - leftX;
			if (span <= 0) return rightF;
			return leftF + ((x - leftX) / span) * (rightF - leftF);
		}
	}
	return cdf.knotsF[lastIndex] as number;
}

/**
 * Computes shifted bracket probability `clamp(F(hi+0.5+deltaF) - F(lo-0.5+deltaF), 0.001, 0.999)`
 * with exact open-tail handling when `lo === null` or `hi === null`.
 */
export function probShifted(
	cdf: WeatherParityCdf,
	lo: number | null,
	hi: number | null,
	deltaF: number,
): number | null {
	if (!Number.isFinite(deltaF)) return null;
	if (lo === null && hi === null) return null;
	if (lo !== null && !Number.isFinite(lo)) return null;
	if (hi !== null && !Number.isFinite(hi)) return null;
	if (lo !== null && hi !== null && hi < lo) return null;

	const raw =
		lo === null
			? evalCdf(cdf, (hi as number) + 0.5 + deltaF)
			: hi === null
				? 1 - evalCdf(cdf, lo - 0.5 + deltaF)
				: evalCdf(cdf, hi + 0.5 + deltaF) - evalCdf(cdf, lo - 0.5 + deltaF);
	if (!Number.isFinite(raw)) return null;
	return Math.min(PROB_CLAMP_MAX, Math.max(PROB_CLAMP_MIN, raw));
}

function isValidHalfSpread(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		value >= 0 &&
		value <= 1
	);
}

/**
 * Looks up the exact matching reference bracket and requires a valid finite
 * `halfSpread` in `[0, 1]`. When no exact bracket matches (e.g., 1°F
 * parity-offset ladders), falls back to the conservative `max(halfSpread)`
 * across every bracket with strict interior overlap, failing closed to `null`
 * if any overlapping bracket is missing/invalid or if none overlap. Never
 * substitutes a default spread.
 */
export function findMatchedBracketHalfSpread(
	brackets: readonly WeatherParityLadderBracket[],
	targetLo: number | null,
	targetHi: number | null,
): number | null {
	if (targetLo === null && targetHi === null) return null;
	if (targetLo !== null && !Number.isFinite(targetLo)) return null;
	if (targetHi !== null && !Number.isFinite(targetHi)) return null;
	if (targetLo !== null && targetHi !== null && targetHi < targetLo) {
		return null;
	}
	for (const bracket of brackets) {
		const loMatches =
			bracket.lo === null
				? targetLo === null
				: targetLo !== null && Math.abs(bracket.lo - targetLo) <= EPS;
		const hiMatches =
			bracket.hi === null
				? targetHi === null
				: targetHi !== null && Math.abs(bracket.hi - targetHi) <= EPS;
		if (!loMatches || !hiMatches) continue;
		return isValidHalfSpread(bracket.halfSpread) ? bracket.halfSpread : null;
	}

	const tMin = targetLo === null ? Number.NEGATIVE_INFINITY : targetLo - 0.5;
	const tMax = targetHi === null ? Number.POSITIVE_INFINITY : targetHi + 0.5;
	let maxHalfSpread: number | null = null;
	for (const bracket of brackets) {
		if (bracket.lo === null && bracket.hi === null) continue;
		if (bracket.lo !== null && !Number.isFinite(bracket.lo)) continue;
		if (bracket.hi !== null && !Number.isFinite(bracket.hi)) continue;
		if (bracket.lo !== null && bracket.hi !== null && bracket.hi < bracket.lo) {
			continue;
		}
		const bMin =
			bracket.lo === null ? Number.NEGATIVE_INFINITY : bracket.lo - 0.5;
		const bMax =
			bracket.hi === null ? Number.POSITIVE_INFINITY : bracket.hi + 0.5;
		if (!(bMin < tMax - EPS && bMax > tMin + EPS)) continue;
		if (!isValidHalfSpread(bracket.halfSpread)) return null;
		maxHalfSpread =
			maxHalfSpread === null
				? bracket.halfSpread
				: Math.max(maxHalfSpread, bracket.halfSpread);
	}
	return maxHalfSpread;
}
