// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/planner/survival-pav`
 * Purpose: Pure Pool-Adjacent-Violators (PAV) isotonic non-increasing
 *   cumulative survival curve builder and exact bracket evaluators (`0.1%`
 *   integer-tenths for percentage series and exact integer-1000 jobs strikes
 *   for `KXPAYROLLS`) matching Probe C3.
 * Scope: Pure. Zero imports, zero I/O, zero clocks, zero env reads.
 * Invariants:
 *   - MONOTONE_NON_INCREASING — `S(k10) = P(val > k10/10)` is non-increasing
 *     after PAV and clamped to `[0, 1]`.
 *   - NO_SMOOTHING_INVERSION — `sAsk[i] = Math.max(pavBid[i], pavAsk[i])` and
 *     `pHigh >= pLow` always hold.
 *   - UNKNOWN_REFUSES — missing flanking strikes or invalid specs return `null`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078
 * @public
 */

export type MacroSurvivalBracketOp =
	| "eq"
	| "between"
	| "le"
	| "lt"
	| "ge"
	| "gt";

export type MacroSurvivalBracketUnit = "tenths" | "jobs";

export interface MacroSurvivalBracketSpec {
	readonly op: MacroSurvivalBracketOp;
	readonly lo10: number;
	readonly hi10: number | null;
	/**
	 * Coordinate unit (`ABSENT_IS_OLD = "tenths"`).
	 * - `"tenths"` / omitted: `0.1%` integer-tenths grid (`S(k10) = P(val > k10/10)`).
	 * - `"jobs"`: exact integer-1000 NFP jobs grid (`S(k) = P(val > k)`).
	 *   Known 1k tie-break: Poly `[0, 25k)` vs Kalshi greater `(0, 25k]`
	 *   (`0/118` historical non-shutdown mismatches).
	 */
	readonly unit?: MacroSurvivalBracketUnit | undefined;
}

export interface MacroKalshiStrikeQuote {
	readonly k10: number;
	readonly yesBid: number;
	readonly yesAsk: number;
}

export interface MacroSurvivalCurve {
	readonly sMid: ReadonlyMap<number, number>;
	readonly sBid: ReadonlyMap<number, number>;
	readonly sAsk: ReadonlyMap<number, number>;
	readonly hsMap: ReadonlyMap<number, number>;
	readonly spdMap: ReadonlyMap<number, number>;
	readonly violations: number;
	readonly strikeCount: number;
}

export interface MacroBracketMidEval {
	readonly p: number;
	readonly hs: number;
	readonly maxSpd: number;
}

export interface MacroBracketConservativeEval {
	readonly pLow: number;
	readonly pHigh: number;
	readonly maxSpd: number;
}

export const DEFAULT_MAX_RAW_KALSHI_STRIKE_SPREAD = 0.25;

const EPS = 1e-9;

function clamp01(value: number): number {
	if (!Number.isFinite(value)) return 0;
	const clamped = Math.min(1, Math.max(0, value));
	return clamped === 0 ? 0 : clamped;
}

/**
 * Pool-Adjacent-Violators isotonic non-increasing regression clamped to `[0, 1]`.
 * Counts strict upward violations (`vals[i] > vals[i - 1] + 1e-9`) before smoothing.
 */
export function pavNonIncreasing(vals: readonly number[]): {
	pav: number[];
	violations: number;
} {
	let violations = 0;
	for (let i = 1; i < vals.length; i += 1) {
		const curr = vals[i] as number;
		const prev = vals[i - 1] as number;
		if (curr > prev + EPS) violations += 1;
	}
	const blocks: Array<{ sum: number; count: number }> = [];
	for (const v of vals) {
		blocks.push({ sum: -v, count: 1 });
		while (blocks.length >= 2) {
			const b = blocks[blocks.length - 1] as { sum: number; count: number };
			const a = blocks[blocks.length - 2] as { sum: number; count: number };
			if (a.sum / a.count > b.sum / b.count) {
				blocks.pop();
				a.sum += b.sum;
				a.count += b.count;
			} else {
				break;
			}
		}
	}
	const pav: number[] = [];
	for (const blk of blocks) {
		const mean = clamp01(-(blk.sum / blk.count));
		for (let i = 0; i < blk.count; i += 1) {
			pav.push(mean);
		}
	}
	return { pav, violations };
}

/**
 * Builds PAV-smoothed midpoint, bid, and ask cumulative survival curves over
 * sorted integer-tenths Kalshi strikes (`S(k10) = P(val > k10/10)`).
 * Rejects duplicate `k10`, fewer than `minStrikes` usable quotes, or raw
 * spreads wider than `maxRawStrikeSpread`.
 */
export function buildMacroSurvivalCurve(
	strikes: readonly MacroKalshiStrikeQuote[],
	minStrikes = 2,
	maxRawStrikeSpread = DEFAULT_MAX_RAW_KALSHI_STRIKE_SPREAD,
): MacroSurvivalCurve | null {
	if (
		!Number.isFinite(minStrikes) ||
		minStrikes < 2 ||
		!Number.isFinite(maxRawStrikeSpread) ||
		maxRawStrikeSpread <= 0
	) {
		return null;
	}
	const seenK10 = new Set<number>();
	const usable: Array<{
		k10: number;
		bid: number;
		ask: number;
		mid: number;
		spd: number;
	}> = [];
	for (const strike of strikes) {
		if (!Number.isInteger(strike.k10)) return null;
		if (seenK10.has(strike.k10)) return null;
		seenK10.add(strike.k10);
		if (
			!Number.isFinite(strike.yesBid) ||
			!Number.isFinite(strike.yesAsk) ||
			strike.yesBid < 0 ||
			strike.yesAsk > 1 ||
			strike.yesAsk < strike.yesBid
		) {
			continue;
		}
		const spd = strike.yesAsk - strike.yesBid;
		if (spd > maxRawStrikeSpread + EPS) continue;
		usable.push({
			k10: strike.k10,
			bid: strike.yesBid,
			ask: strike.yesAsk,
			mid: (strike.yesBid + strike.yesAsk) / 2,
			spd,
		});
	}
	if (usable.length < minStrikes) return null;
	usable.sort((a, b) => a.k10 - b.k10);

	const { pav: pavMid, violations } = pavNonIncreasing(
		usable.map((pt) => pt.mid),
	);
	const { pav: pavBid } = pavNonIncreasing(usable.map((pt) => pt.bid));
	const { pav: pavAsk } = pavNonIncreasing(usable.map((pt) => pt.ask));

	const sMid = new Map<number, number>();
	const sBid = new Map<number, number>();
	const sAsk = new Map<number, number>();
	const hsMap = new Map<number, number>();
	const spdMap = new Map<number, number>();
	for (let i = 0; i < usable.length; i += 1) {
		const pt = usable[i] as (typeof usable)[number];
		const bidVal = pavBid[i] as number;
		const askVal = pavAsk[i] as number;
		sMid.set(pt.k10, pavMid[i] as number);
		sBid.set(pt.k10, bidVal);
		sAsk.set(pt.k10, Math.max(bidVal, askVal));
		hsMap.set(pt.k10, pt.spd / 2);
		spdMap.set(pt.k10, pt.spd);
	}
	return {
		sMid,
		sBid,
		sAsk,
		hsMap,
		spdMap,
		violations,
		strikeCount: usable.length,
	};
}

function isMultipleOf1000(v: number): boolean {
	return Number.isFinite(v) && Number.isInteger(v) && Math.abs(v) % 1000 === 0;
}

function isValidBracketSpec(br: MacroSurvivalBracketSpec): boolean {
	if (br.unit === "jobs") {
		if (br.op === "eq") return false;
		if (!isMultipleOf1000(br.lo10)) return false;
		if (br.op === "between") {
			return br.hi10 !== null && isMultipleOf1000(br.hi10) && br.hi10 > br.lo10;
		}
		if (br.op === "le" || br.op === "lt" || br.op === "ge" || br.op === "gt") {
			return br.hi10 === null;
		}
		return false;
	}
	if (br.unit !== undefined && br.unit !== "tenths") return false;
	if (!Number.isInteger(br.lo10)) return false;
	if (br.op === "eq") {
		return br.hi10 === br.lo10;
	}
	if (br.op === "between") {
		return br.hi10 !== null && Number.isInteger(br.hi10) && br.hi10 > br.lo10;
	}
	if (br.op === "le" || br.op === "lt" || br.op === "ge" || br.op === "gt") {
		return br.hi10 === null;
	}
	return false;
}

function normalizeStrikeKey(v: number): number {
	return v === 0 ? 0 : v;
}

/**
 * Resolves exact survival-curve strike keys for a validated bracket spec.
 * - `"tenths"` / omitted: `lo10 - 1` / `hi10` offsets match `0.1%` discretization.
 * - `"jobs"`: exact strike lookup (`between -> [lo, hi]`, `lt/le/gt/ge -> [lo]`),
 *   zero `lo - 1000` fallback. Known 1k tie-break: Poly `[0, 25k)` vs Kalshi
 *   greater `(0, 25k]` (`0/118` historical non-shutdown mismatches).
 */
function resolveBracketStrikePair(
	br: MacroSurvivalBracketSpec,
):
	| { readonly kind: "diff"; readonly a: number; readonly b: number }
	| { readonly kind: "le"; readonly a: number }
	| { readonly kind: "ge"; readonly a: number }
	| null {
	if (br.unit === "jobs") {
		const lo = normalizeStrikeKey(br.lo10);
		if (br.op === "between") {
			return { kind: "diff", a: lo, b: normalizeStrikeKey(br.hi10 as number) };
		}
		if (br.op === "le" || br.op === "lt") return { kind: "le", a: lo };
		if (br.op === "ge" || br.op === "gt") return { kind: "ge", a: lo };
		return null;
	}
	if (br.op === "eq") {
		return { kind: "diff", a: br.lo10 - 1, b: br.lo10 };
	}
	if (br.op === "between") {
		return { kind: "diff", a: br.lo10 - 1, b: br.hi10 as number };
	}
	if (br.op === "le") return { kind: "le", a: br.lo10 };
	if (br.op === "lt") return { kind: "le", a: br.lo10 - 1 };
	if (br.op === "ge") return { kind: "ge", a: br.lo10 - 1 };
	if (br.op === "gt") return { kind: "ge", a: br.lo10 };
	return null;
}

/** Evaluates a bracket probability from the PAV midpoint survival curve. */
export function evalBracketFromSurvival(
	br: MacroSurvivalBracketSpec,
	sMid: ReadonlyMap<number, number>,
	hsMap: ReadonlyMap<number, number>,
	spdMap: ReadonlyMap<number, number>,
): MacroBracketMidEval | null {
	if (!isValidBracketSpec(br)) return null;
	const strikes = resolveBracketStrikePair(br);
	if (strikes === null) return null;
	const g = (k: number) => sMid.get(k);
	const h = (k: number) => hsMap.get(k) ?? 0;
	const sp = (k: number) => spdMap.get(k) ?? 0;

	if (strikes.kind === "diff") {
		const sa = g(strikes.a);
		const sb = g(strikes.b);
		if (sa === undefined || sb === undefined) return null;
		return {
			p: clamp01(sa - sb),
			hs: h(strikes.a) + h(strikes.b),
			maxSpd: Math.max(sp(strikes.a), sp(strikes.b)),
		};
	}
	const sa = g(strikes.a);
	if (sa === undefined) return null;
	if (strikes.kind === "le") {
		return { p: clamp01(1 - sa), hs: h(strikes.a), maxSpd: sp(strikes.a) };
	}
	return { p: clamp01(sa), hs: h(strikes.a), maxSpd: sp(strikes.a) };
}

/**
 * Evaluates conservative `[pLow, pHigh]` bracket bounds from the separate
 * PAV-smoothed bid and ask survival curves. Guarantees `0 <= pLow <= pHigh <= 1`.
 */
export function evalBracketConservative(
	br: MacroSurvivalBracketSpec,
	sBid: ReadonlyMap<number, number>,
	sAsk: ReadonlyMap<number, number>,
	spdMap: ReadonlyMap<number, number>,
): MacroBracketConservativeEval | null {
	if (!isValidBracketSpec(br)) return null;
	const strikes = resolveBracketStrikePair(br);
	if (strikes === null) return null;
	const gb = (k: number) => sBid.get(k);
	const ga = (k: number) => sAsk.get(k);
	const sp = (k: number) => spdMap.get(k) ?? 0;

	if (strikes.kind === "diff") {
		const ba = gb(strikes.a);
		const aa = ga(strikes.a);
		const bb = gb(strikes.b);
		const ab = ga(strikes.b);
		if (
			ba === undefined ||
			aa === undefined ||
			bb === undefined ||
			ab === undefined
		) {
			return null;
		}
		const pLow = clamp01(ba - ab);
		const pHigh = Math.max(pLow, clamp01(aa - bb));
		return { pLow, pHigh, maxSpd: Math.max(sp(strikes.a), sp(strikes.b)) };
	}
	const ba = gb(strikes.a);
	const aa = ga(strikes.a);
	if (ba === undefined || aa === undefined) return null;
	if (strikes.kind === "le") {
		const pLow = clamp01(1 - aa);
		const pHigh = Math.max(pLow, clamp01(1 - ba));
		return { pLow, pHigh, maxSpd: sp(strikes.a) };
	}
	const pLow = clamp01(ba);
	const pHigh = Math.max(pLow, clamp01(aa));
	return { pLow, pHigh, maxSpd: sp(strikes.a) };
}
