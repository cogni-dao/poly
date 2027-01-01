// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/planner/cdf-shift`
 * Purpose: Pure continuous shifted-CDF builder and evaluator over exact-ICAO
 *   Fahrenheit reference temperature bracket ladders using monotone
 *   Fritsch-Carlson Probit-PCHIP interpolation.
 * Scope: Pure. Zero external imports, zero I/O, zero clocks.
 * Invariants:
 *   - FAHRENHEIT_ONLY — refuses any unit other than `"F"`.
 *   - CONTIGUOUS_INTERIOR — rejects overlapping, inverted, or gapped interior
 *     brackets and misaligned open tails (`null`).
 *   - MONOTONE_PROBIT_PCHIP — interpolates strictly interior knots
 *     (`1e-4 < F < 1 - 1e-4`) in probit space with Fritsch-Carlson tangents,
 *     linear probit tail extrapolation, and Gaussian fallback when `< 2`
 *     interior probit knots exist.
 *   - ABSENT_IS_OLD — `tailTauF` is still validated (`finite && > 0`) for
 *     config/caller compatibility, though unused by Probit-PCHIP.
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
const PROBIT_KNOT_MIN = 1e-4;
const PROBIT_KNOT_MAX = 1 - PROBIT_KNOT_MIN;
const GAUSS_KNOT_MIN = 0.015;
const GAUSS_KNOT_MAX = 0.985;
const SIGMA_MIN = 0.5;
const SIGMA_MAX = 8.0;
const SLOPE_MIN = 0.125;
const SLOPE_MAX = 2.0;
const Z_CLAMP = 12;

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
	/** Retained and validated for `ABSENT_IS_OLD` compatibility; unused by Probit-PCHIP. */
	readonly tailTauF: number;
	readonly rawSum: number;
	readonly pLow: number;
	readonly pHigh: number;
	readonly knotsX: readonly number[];
	readonly knotsF: readonly number[];
	readonly muG: number;
	readonly sigG: number;
	readonly probitX: readonly number[];
	readonly probitZ: readonly number[];
	readonly probitM: readonly number[];
	readonly slopeL: number;
	readonly slopeR: number;
}

function clamp(value: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, value));
}

function mean(values: readonly number[]): number {
	if (values.length === 0) return 0;
	let sum = 0;
	for (const value of values) sum += value;
	return sum / values.length;
}

/**
 * Standard normal CDF via Abramowitz & Stegun `7.1.26` `erf` approximation
 * (max error `< 1.5e-7`).
 */
export function normCdf(z: number): number {
	if (Number.isNaN(z)) return Number.NaN;
	if (z === Number.NEGATIVE_INFINITY) return 0;
	if (z === Number.POSITIVE_INFINITY) return 1;
	const sign = z < 0 ? -1 : 1;
	const absX = Math.abs(z) * Math.SQRT1_2;
	const t = 1 / (1 + 0.3275911 * absX);
	const poly =
		((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) *
			t +
			0.254829592) *
		t;
	const erf = sign * (1 - poly * Math.exp(-absX * absX));
	return clamp(0.5 * (1 + erf), 0, 1);
}

/**
 * Inverse standard normal CDF via Acklam's rational approximation
 * (max relative error `< 1.15e-9`).
 */
export function normInv(p: number): number {
	if (Number.isNaN(p)) return Number.NaN;
	if (p <= 0) return Number.NEGATIVE_INFINITY;
	if (p >= 1) return Number.POSITIVE_INFINITY;
	const a = [
		-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
		1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
	] as const;
	const b = [
		-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
		6.680131188771972e1, -1.328068155288572e1,
	] as const;
	const c = [
		-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
		-2.549732539343734, 4.374664141464968, 2.938163982698783,
	] as const;
	const d = [
		7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
		3.754408661907416,
	] as const;
	const pLow = 0.02425;
	const pHigh = 1 - pLow;
	if (p < pLow) {
		const q = Math.sqrt(-2 * Math.log(p));
		return (
			(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
			((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
		);
	}
	if (p <= pHigh) {
		const q = p - 0.5;
		const r = q * q;
		return (
			((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) *
				q) /
			(((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1)
		);
	}
	const q = Math.sqrt(-2 * Math.log(1 - p));
	return -(
		(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
		((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1)
	);
}

/**
 * Builds a normalized monotone Fritsch-Carlson Probit-PCHIP CDF from a
 * Fahrenheit bracket ladder. Filters finite `mid >= 0` first, then enforces
 * `>= 3` brackets, `rawSum` in `[0.75, 1.35]`, `>= 1` interior bracket, and
 * strict non-overlapping, non-inverted, contiguous bracket boundaries.
 * `tailTauF` is validated (`finite && > 0`) strictly for `ABSENT_IS_OLD`
 * compatibility and is unused by Probit-PCHIP interpolation or tails.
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
	let wmSum = 0;
	let wSum = 0;
	const mids: Array<{ mid: number; p: number }> = [];
	for (const bracket of interior) {
		const p = bracket.mid / rawSum;
		const mid = (bracket.lo + bracket.hi) / 2;
		mids.push({ mid, p });
		wmSum += mid * p;
		wSum += p;
		cumulative += p;
		knotsX.push(bracket.hi + 0.5);
		knotsF.push(clamp(cumulative, 0, 1));
	}

	const muW =
		wSum > 0
			? wmSum / wSum
			: (firstInterior.lo - 0.5 + lastInterior.hi + 0.5) / 2;
	let varW = 0;
	for (const entry of mids) {
		varW += entry.p * (entry.mid - muW) ** 2;
	}
	const sigW = clamp(
		Math.sqrt(Math.max(0, wSum > 0 ? varW / wSum : 1)),
		SIGMA_MIN,
		SIGMA_MAX,
	);

	const gx: number[] = [];
	const gz: number[] = [];
	for (let i = 0; i < knotsX.length; i += 1) {
		const fi = knotsF[i] as number;
		if (fi > GAUSS_KNOT_MIN && fi < GAUSS_KNOT_MAX) {
			gx.push(knotsX[i] as number);
			gz.push(normInv(fi));
		}
	}
	let muG = muW;
	let sigG = sigW;
	if (gx.length >= 2) {
		const mx = mean(gx);
		const mz = mean(gz);
		let sxx = 0;
		let sxz = 0;
		for (let i = 0; i < gx.length; i += 1) {
			const dx = (gx[i] as number) - mx;
			sxx += dx * dx;
			sxz += dx * ((gz[i] as number) - mz);
		}
		if (sxx > 1e-9 && sxz > 1e-9) {
			sigG = clamp(sxx / sxz, SIGMA_MIN, SIGMA_MAX);
			muG = mx - mz * sigG;
		}
	}
	if (!Number.isFinite(muG) || !Number.isFinite(sigG) || sigG < SIGMA_MIN) {
		muG = muW;
		sigG = sigW;
	}

	const probitX: number[] = [];
	const probitZ: number[] = [];
	for (let i = 0; i < knotsX.length; i += 1) {
		const fi = knotsF[i] as number;
		if (fi <= PROBIT_KNOT_MIN || fi >= PROBIT_KNOT_MAX) continue;
		const zi = normInv(fi);
		if (Number.isFinite(zi)) {
			probitX.push(knotsX[i] as number);
			const prevZ =
				probitZ.length > 0
					? (probitZ[probitZ.length - 1] as number)
					: Number.NEGATIVE_INFINITY;
			probitZ.push(Math.max(prevZ, zi));
		}
	}

	const n = probitX.length;
	const probitM = new Array<number>(n).fill(0);
	const base = clamp(1 / sigG, SLOPE_MIN, SLOPE_MAX);
	let slopeL = base;
	let slopeR = base;
	if (n === 2) {
		const d0 = Math.max(
			0,
			((probitZ[1] as number) - (probitZ[0] as number)) /
				((probitX[1] as number) - (probitX[0] as number)),
		);
		probitM[0] = d0;
		probitM[1] = d0;
		slopeL = clamp(d0 > 1e-6 ? d0 : base, SLOPE_MIN, SLOPE_MAX);
		slopeR = slopeL;
	} else if (n >= 3) {
		const h = new Array<number>(n - 1);
		const d = new Array<number>(n - 1);
		for (let k = 0; k < n - 1; k += 1) {
			const hk = (probitX[k + 1] as number) - (probitX[k] as number);
			h[k] = hk;
			d[k] = Math.max(
				0,
				((probitZ[k + 1] as number) - (probitZ[k] as number)) / hk,
			);
		}
		for (let k = 1; k < n - 1; k += 1) {
			const dPrev = d[k - 1] as number;
			const dCurr = d[k] as number;
			if (dPrev <= 1e-12 || dCurr <= 1e-12) {
				probitM[k] = 0;
			} else {
				const w1 = 2 * (h[k] as number) + (h[k - 1] as number);
				const w2 = (h[k] as number) + 2 * (h[k - 1] as number);
				probitM[k] = (w1 + w2) / (w1 / dPrev + w2 / dCurr);
			}
		}
		const h0 = h[0] as number;
		const h1 = h[1] as number;
		const d0 = d[0] as number;
		const d1 = d[1] as number;
		const m0 = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
		probitM[0] = m0 <= 0 || d0 <= 1e-12 ? 0 : Math.min(m0, 3 * d0);

		const hLast = h[n - 2] as number;
		const hPrev = h[n - 3] as number;
		const dLast = d[n - 2] as number;
		const dPrev = d[n - 3] as number;
		const mN = ((2 * hLast + hPrev) * dLast - hLast * dPrev) / (hLast + hPrev);
		probitM[n - 1] = mN <= 0 || dLast <= 1e-12 ? 0 : Math.min(mN, 3 * dLast);

		for (let k = 0; k < n - 1; k += 1) {
			const dk = d[k] as number;
			if (dk <= 1e-12) {
				probitM[k] = 0;
				probitM[k + 1] = 0;
			} else {
				const a = (probitM[k] as number) / dk;
				const b = (probitM[k + 1] as number) / dk;
				const s2 = a * a + b * b;
				if (s2 > 9) {
					const tau = 3 / Math.sqrt(s2);
					probitM[k] = tau * a * dk;
					probitM[k + 1] = tau * b * dk;
				}
			}
		}
		const mFirst = probitM[0] as number;
		const mLast = probitM[n - 1] as number;
		slopeL = clamp(
			mFirst > 1e-6 ? mFirst : d0 > 1e-6 ? d0 : base,
			SLOPE_MIN,
			SLOPE_MAX,
		);
		slopeR = clamp(
			mLast > 1e-6 ? mLast : dLast > 1e-6 ? dLast : base,
			SLOPE_MIN,
			SLOPE_MAX,
		);
	}

	return {
		unit: "F",
		tailTauF,
		rawSum,
		pLow,
		pHigh,
		knotsX,
		knotsF,
		muG,
		sigG,
		probitX,
		probitZ,
		probitM,
		slopeL,
		slopeR,
	};
}

/**
 * Evaluates a built monotone Fritsch-Carlson Probit-PCHIP CDF at `x` (°F),
 * falling back to the fitted Gaussian `(muG, sigG)` when `< 2` interior
 * probit knots exist.
 */
export function evalCdf(cdf: WeatherParityCdf, x: number): number {
	if (Number.isNaN(x)) return Number.NaN;
	if (x === Number.NEGATIVE_INFINITY) return 0;
	if (x === Number.POSITIVE_INFINITY) return 1;
	const n = cdf.probitX.length;
	if (n < 2) {
		return normCdf(clamp((x - cdf.muG) / cdf.sigG, -Z_CLAMP, Z_CLAMP));
	}
	const xFirst = cdf.probitX[0] as number;
	const xLast = cdf.probitX[n - 1] as number;
	let z: number;
	if (x <= xFirst) {
		z = (cdf.probitZ[0] as number) + cdf.slopeL * (x - xFirst);
	} else if (x >= xLast) {
		z = (cdf.probitZ[n - 1] as number) + cdf.slopeR * (x - xLast);
	} else {
		let k = 0;
		while (k < n - 2 && x > (cdf.probitX[k + 1] as number)) k += 1;
		const x0 = cdf.probitX[k] as number;
		const h = (cdf.probitX[k + 1] as number) - x0;
		const t = (x - x0) / h;
		const t2 = t * t;
		const t3 = t2 * t;
		z =
			(2 * t3 - 3 * t2 + 1) * (cdf.probitZ[k] as number) +
			(t3 - 2 * t2 + t) * h * (cdf.probitM[k] as number) +
			(-2 * t3 + 3 * t2) * (cdf.probitZ[k + 1] as number) +
			(t3 - t2) * h * (cdf.probitM[k + 1] as number);
	}
	return normCdf(clamp(z, -Z_CLAMP, Z_CLAMP));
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
