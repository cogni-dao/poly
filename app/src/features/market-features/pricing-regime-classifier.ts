// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/market-features/pricing-regime-classifier`
 * Purpose: Pure, prefix-invariant Layer 2 causal pricing-regime classifier and
 *   stateless `StreamingFeatureSnapshot` adapter shared by live planners and
 *   offline catalog replay (`task.1791071432`).
 * Scope: Pure deterministic math. Zero I/O, zero clocks (`Date.now`,
 *   `performance.now`), zero randomness (`Math.random`), zero `node:*`, zero `zod`.
 * Invariants:
 *   - PREFIX_INVARIANT — `classify(bars[0..t]).at(-1)` equals `classify(bars)[t]`.
 *   - BOUNDED_MEMORY — fixed `Float64Array` ring buffers (`O(1)` per update).
 *   - PIT_EXTERNAL_FAIR — `externalFairBasisCents = (pHat - price) * 100`
 *     strictly when `externalFair.observedAtMs <= obs.observedAtMs` and age is
 *     within `maxExternalFairAgeMs`, matching `streaming-feature-engine.ts:687`.
 *   - HONEST_SNAPSHOT_ADAPTER — `classifyPricingRegimeFromSnapshot` operates on
 *     event-driven WS deltas (quote-flicker Hawkes, non-decaying CUSUM at
 *     `streaming-feature-engine.ts:815-816`, no `rho1`/`lastDp`/`barsSinceJump`/
 *     `barsSinceLeadFlip`); it is a fail-safe defensive gate, not claimed
 *     statistically identical to discrete-bar `spike.5041` backtests.
 * Links: https://poly.cognidao.org/knowledge/pricing-regime-classifier,
 *   https://poly.cognidao.org/knowledge/prediction-market-patterns-indicators,
 *   work/items/task.1791071432
 * @public
 */

import type { StreamingFeatureSnapshot } from "./streaming-feature-engine";

export type PricingRegime =
	| "stationary_chop"
	| "post_shock_overshoot"
	| "momentum_continuation"
	| "lead_flip_inflection"
	| "one_way_blowout";

export type PricingRegimeActionPosture =
	| "freeze_openings"
	| "allow_if_anchored_or_ev_positive";

export interface PricingRegimeExternalFair {
	readonly pHat: number;
	readonly sigmaModel: number;
	readonly observedAtMs: number;
}

export interface PricingRegimeSignal {
	readonly regime: PricingRegime;
	readonly trendScore: number; // [-1, +1] efficiency-weighted logit drift
	readonly reversionScore: number; // [0, 1] 1-VR5, -rho1, EWMA z-dislocation
	readonly shockProb: number; // [0, 1] Hawkes jump intensity + CUSUM
	readonly confidence: number; // [0, 1] warmup & decision-boundary margin
	readonly warmedUp: boolean; // false below minWarmupBars (15)
	readonly externalFairBasisCents: number | null;
}

export interface PricingRegimeBarObservation {
	readonly observedAtMs: number;
	readonly price: number;
	readonly externalFair?: PricingRegimeExternalFair | null | undefined;
}

export interface PricingRegimeConfig {
	readonly jumpThreshold: number;
	readonly trendThreshold: number;
	readonly efficiencyThreshold: number;
	readonly reversionThreshold: number;
	readonly blowoutTrendThreshold: number;
	readonly blowoutEfficiencyThreshold: number;
	readonly minWarmupBars: number;
	readonly blowoutLowProb: number;
	readonly blowoutHighProb: number;
	readonly leadFlipLookbackBars: number;
	readonly leadFlipBandProb: number;
	readonly maxExternalFairAgeMs: number;
	readonly logitTrendScale: number;
	readonly ewmaAlpha: number;
	readonly hawkesBaseline: number;
	readonly hawkesJumpAlpha: number;
	readonly hawkesDecayPerBar: number;
	readonly hawkesSatRate: number;
	readonly cusumSlack: number;
	readonly cusumSat: number;
	readonly cusumDecay: number;
	readonly snapshotMaxAgeMs: number;
	readonly snapshotHawkesBaseline: number;
	readonly snapshotHawkesSat: number;
}

export const DEFAULT_PRICING_REGIME_CONFIG: PricingRegimeConfig = Object.freeze(
	{
		jumpThreshold: 0.03,
		trendThreshold: 0.35,
		efficiencyThreshold: 0.35,
		reversionThreshold: 0.55,
		blowoutTrendThreshold: 0.6,
		blowoutEfficiencyThreshold: 0.55,
		minWarmupBars: 15,
		blowoutLowProb: 0.2,
		blowoutHighProb: 0.8,
		leadFlipLookbackBars: 5,
		leadFlipBandProb: 0.15,
		maxExternalFairAgeMs: 30_000,
		logitTrendScale: 0.5,
		ewmaAlpha: 0.1,
		hawkesBaseline: 0.05,
		hawkesJumpAlpha: 1.0,
		hawkesDecayPerBar: 0.6,
		hawkesSatRate: 1.0,
		cusumSlack: 0.5,
		cusumSat: 6.0,
		cusumDecay: 0.9,
		snapshotMaxAgeMs: 5_000,
		snapshotHawkesBaseline: 0.05,
		snapshotHawkesSat: 1.5,
	},
);

export interface PricingRegimeClassifier {
	observe(obs: PricingRegimeBarObservation): PricingRegimeSignal;
	reset(): void;
}

const LOGIT_RING_CAPACITY = 32;
const RET_RING_CAPACITY = 31; // Matches min(sampleCount - 1, 31) consecutive returns over 32 logits.
const PROB_MIN = 0.001;
const PROB_MAX = 0.999;
const HALF_PI = Math.PI / 2;
const SNAPSHOT_LEAD_FLIP_BAND = 0.1;

function clamp(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min;
	return value < min ? min : value > max ? max : value;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function logit(p: number): number {
	const c = clamp(p, PROB_MIN, PROB_MAX);
	return Math.log(c / (1 - c));
}

function resolveConfig(
	overrides?: Partial<PricingRegimeConfig>,
): PricingRegimeConfig {
	if (!overrides) return DEFAULT_PRICING_REGIME_CONFIG;
	return { ...DEFAULT_PRICING_REGIME_CONFIG, ...overrides };
}

function computeExternalFairBasisCents(
	price: number,
	observedAtMs: number,
	externalFair: PricingRegimeExternalFair | null | undefined,
	maxAgeMs: number,
): number | null {
	if (
		externalFair === null ||
		externalFair === undefined ||
		!isFiniteNumber(externalFair.pHat) ||
		externalFair.pHat <= 0 ||
		externalFair.pHat >= 1 ||
		!isFiniteNumber(externalFair.sigmaModel) ||
		externalFair.sigmaModel < 0 ||
		!isFiniteNumber(externalFair.observedAtMs) ||
		!isFiniteNumber(observedAtMs)
	) {
		return null;
	}
	if (externalFair.observedAtMs > observedAtMs) return null;
	if (observedAtMs - externalFair.observedAtMs > maxAgeMs) return null;
	return (externalFair.pHat - price) * 100;
}

function neutralSignal(
	externalFairBasisCents: number | null = null,
): PricingRegimeSignal {
	return {
		regime: "stationary_chop",
		trendScore: 0,
		reversionScore: 0,
		shockProb: 0,
		confidence: 0,
		warmedUp: false,
		externalFairBasisCents,
	};
}

function barBoundaryMargin(args: {
	readonly regime: PricingRegime;
	readonly p: number;
	readonly trendScore: number;
	readonly er: number;
	readonly reversionScore: number;
	readonly shockProb: number;
	readonly lastDp: number;
	readonly barsSinceJump: number;
	readonly cfg: PricingRegimeConfig;
}): number {
	const {
		regime,
		p,
		trendScore,
		er,
		reversionScore,
		shockProb,
		lastDp,
		barsSinceJump,
		cfg,
	} = args;
	const absTrend = Math.abs(trendScore);
	const absDp = Math.abs(lastDp);
	switch (regime) {
		case "one_way_blowout": {
			const lowDist = clamp(
				(cfg.blowoutLowProb - p) / Math.max(1e-9, cfg.blowoutLowProb),
				0,
				1,
			);
			const highDist = clamp(
				(p - cfg.blowoutHighProb) / Math.max(1e-9, 1 - cfg.blowoutHighProb),
				0,
				1,
			);
			const trendDist = Math.min(
				clamp(
					(absTrend - cfg.blowoutTrendThreshold) /
						Math.max(1e-9, 1 - cfg.blowoutTrendThreshold),
					0,
					1,
				),
				clamp(
					(er - cfg.blowoutEfficiencyThreshold) /
						Math.max(1e-9, 1 - cfg.blowoutEfficiencyThreshold),
					0,
					1,
				),
			);
			return Math.max(lowDist, highDist, trendDist);
		}
		case "post_shock_overshoot": {
			const shockDist = Math.max(
				clamp((shockProb - 0.55) / 0.45, 0, 1),
				clamp(
					(absDp - cfg.jumpThreshold) / Math.max(1e-9, cfg.jumpThreshold),
					0,
					1,
				),
			);
			const marginA = Math.min(
				shockDist,
				clamp(
					(reversionScore - cfg.reversionThreshold) /
						Math.max(1e-9, 1 - cfg.reversionThreshold),
					0,
					1,
				),
			);
			const marginB =
				absDp >= cfg.jumpThreshold && absTrend < cfg.trendThreshold
					? 0.5 *
						clamp(
							(cfg.trendThreshold - absTrend) /
								Math.max(1e-9, cfg.trendThreshold),
							0,
							1,
						)
					: barsSinceJump <= 3
						? 0.5 *
							clamp(
								(reversionScore - cfg.reversionThreshold) /
									Math.max(1e-9, 1 - cfg.reversionThreshold),
								0,
								1,
							)
						: 0;
			return clamp(Math.max(marginA, marginB), 0, 1);
		}
		case "lead_flip_inflection": {
			return clamp(
				(cfg.leadFlipBandProb - Math.abs(p - 0.5)) /
					Math.max(1e-9, cfg.leadFlipBandProb),
				0,
				1,
			);
		}
		case "momentum_continuation": {
			return Math.min(
				clamp(
					(absTrend - cfg.trendThreshold) /
						Math.max(1e-9, 1 - cfg.trendThreshold),
					0,
					1,
				),
				clamp(
					(er - cfg.efficiencyThreshold) /
						Math.max(1e-9, 1 - cfg.efficiencyThreshold),
					0,
					1,
				),
			);
		}
		case "stationary_chop": {
			const bandHalf = Math.max(
				1e-9,
				Math.min(0.5 - cfg.blowoutLowProb, cfg.blowoutHighProb - 0.5),
			);
			return clamp(
				Math.min(
					Math.max(0, 1 - absTrend / Math.max(1e-9, cfg.trendThreshold)),
					Math.max(0, 1 - er / Math.max(1e-9, cfg.efficiencyThreshold)),
					Math.max(0, 1 - shockProb / 0.55),
					Math.max(0, (bandHalf - Math.abs(p - 0.5)) / bandHalf),
				),
				0,
				1,
			);
		}
	}
}

function snapshotBoundaryMargin(args: {
	readonly regime: PricingRegime;
	readonly mid: number;
	readonly trendScore: number;
	readonly er: number;
	readonly reversionScore: number;
	readonly shockProb: number;
	readonly zDislocation: number | null;
	readonly cfg: PricingRegimeConfig;
}): number {
	const {
		regime,
		mid,
		trendScore,
		er,
		reversionScore,
		shockProb,
		zDislocation,
		cfg,
	} = args;
	const absTrend = Math.abs(trendScore);
	switch (regime) {
		case "one_way_blowout": {
			const lowDist = clamp(
				(cfg.blowoutLowProb - mid) / Math.max(1e-9, cfg.blowoutLowProb),
				0,
				1,
			);
			const highDist = clamp(
				(mid - cfg.blowoutHighProb) / Math.max(1e-9, 1 - cfg.blowoutHighProb),
				0,
				1,
			);
			const trendDist = Math.min(
				clamp(
					(absTrend - cfg.blowoutTrendThreshold) /
						Math.max(1e-9, 1 - cfg.blowoutTrendThreshold),
					0,
					1,
				),
				clamp(
					(er - cfg.blowoutEfficiencyThreshold) /
						Math.max(1e-9, 1 - cfg.blowoutEfficiencyThreshold),
					0,
					1,
				),
			);
			return Math.max(lowDist, highDist, trendDist);
		}
		case "post_shock_overshoot": {
			return Math.min(
				clamp((shockProb - 0.55) / 0.45, 0, 1),
				clamp(
					(reversionScore - cfg.reversionThreshold) /
						Math.max(1e-9, 1 - cfg.reversionThreshold),
					0,
					1,
				),
			);
		}
		case "lead_flip_inflection": {
			return clamp(
				(SNAPSHOT_LEAD_FLIP_BAND - Math.abs(mid - 0.5)) /
					SNAPSHOT_LEAD_FLIP_BAND,
				0,
				1,
			);
		}
		case "momentum_continuation": {
			return Math.min(
				clamp(
					(absTrend - cfg.trendThreshold) /
						Math.max(1e-9, 1 - cfg.trendThreshold),
					0,
					1,
				),
				clamp(
					(er - cfg.efficiencyThreshold) /
						Math.max(1e-9, 1 - cfg.efficiencyThreshold),
					0,
					1,
				),
			);
		}
		case "stationary_chop": {
			const bandHalf = Math.max(
				1e-9,
				Math.min(0.5 - cfg.blowoutLowProb, cfg.blowoutHighProb - 0.5),
			);
			const zTerm =
				zDislocation !== null && Math.abs(mid - 0.5) <= SNAPSHOT_LEAD_FLIP_BAND
					? Math.max(0, 1 - Math.abs(zDislocation) / 2.0)
					: 1;
			return clamp(
				Math.min(
					Math.max(0, 1 - absTrend / Math.max(1e-9, cfg.trendThreshold)),
					Math.max(0, 1 - er / Math.max(1e-9, cfg.efficiencyThreshold)),
					Math.max(0, 1 - shockProb / 0.55),
					Math.max(0, (bandHalf - Math.abs(mid - 0.5)) / bandHalf),
					zTerm,
				),
				0,
				1,
			);
		}
	}
}

function ringVariance(
	buf: Float64Array,
	head: number,
	count: number,
	capacity: number,
): number {
	if (count < 2) return 0;
	let sum = 0;
	for (let i = 0; i < count; i++) {
		sum += buf[(head + i) % capacity] as number;
	}
	const mean = sum / count;
	let sq = 0;
	for (let i = 0; i < count; i++) {
		const d = (buf[(head + i) % capacity] as number) - mean;
		sq += d * d;
	}
	return sq / count;
}

/** Stateful, bounded-memory (`Float64Array(32)`) causal bar regime classifier. */
export function createPricingRegimeClassifier(
	configOverrides?: Partial<PricingRegimeConfig>,
): PricingRegimeClassifier {
	const cfg = resolveConfig(configOverrides);
	const logitBuf = new Float64Array(LOGIT_RING_CAPACITY);
	const retBuf = new Float64Array(RET_RING_CAPACITY);
	const vr5Buf = new Float64Array(RET_RING_CAPACITY);

	let logitHead = 0;
	let logitCount = 0;
	let retHead = 0;
	let retCount = 0;
	let sampleCount = 0;
	let lastObservedAtMs: number | null = null;
	let lastPrice: number | null = null;
	let lastLogit: number | null = null;
	let ewmaMean = 0;
	let ewmaVar = 0;
	let hawkesLambda = cfg.hawkesBaseline;
	let cusumUp = 0;
	let cusumDown = 0;
	let barsSinceJump = Number.POSITIVE_INFINITY;
	let prevSide = 0;
	let barsSinceLeadFlip = Number.POSITIVE_INFINITY;

	function reset(): void {
		logitBuf.fill(0);
		retBuf.fill(0);
		vr5Buf.fill(0);
		logitHead = 0;
		logitCount = 0;
		retHead = 0;
		retCount = 0;
		sampleCount = 0;
		lastObservedAtMs = null;
		lastPrice = null;
		lastLogit = null;
		ewmaMean = 0;
		ewmaVar = 0;
		hawkesLambda = cfg.hawkesBaseline;
		cusumUp = 0;
		cusumDown = 0;
		barsSinceJump = Number.POSITIVE_INFINITY;
		prevSide = 0;
		barsSinceLeadFlip = Number.POSITIVE_INFINITY;
	}

	function observe(obs: PricingRegimeBarObservation): PricingRegimeSignal {
		if (
			!obs ||
			!isFiniteNumber(obs.observedAtMs) ||
			!isFiniteNumber(obs.price) ||
			obs.price <= 0 ||
			obs.price >= 1
		) {
			reset();
			return neutralSignal();
		}
		if (lastObservedAtMs !== null && obs.observedAtMs < lastObservedAtMs) {
			reset();
			return neutralSignal();
		}

		const p = obs.price;
		const x = logit(p);
		const lastDp = lastPrice !== null ? p - lastPrice : 0;

		// Push logit into 32-bar ring.
		if (logitCount < LOGIT_RING_CAPACITY) {
			logitBuf[(logitHead + logitCount) % LOGIT_RING_CAPACITY] = x;
			logitCount += 1;
		} else {
			logitBuf[logitHead] = x;
			logitHead = (logitHead + 1) % LOGIT_RING_CAPACITY;
		}

		// Push consecutive logit return into 31-entry ring (matches logitBuf span).
		if (lastLogit !== null) {
			const r = x - lastLogit;
			if (retCount < RET_RING_CAPACITY) {
				retBuf[(retHead + retCount) % RET_RING_CAPACITY] = r;
				retCount += 1;
			} else {
				retBuf[retHead] = r;
				retHead = (retHead + 1) % RET_RING_CAPACITY;
			}
		}

		sampleCount += 1;

		// Causal EWMA z-dislocation computed strictly against pre-update mean/var.
		let z: number | null = null;
		if (sampleCount === 1) {
			ewmaMean = x;
			ewmaVar = 0;
		} else {
			if (ewmaVar > 1e-12) {
				z = (x - ewmaMean) / Math.sqrt(ewmaVar);
			}
			const diff = x - ewmaMean;
			ewmaMean += cfg.ewmaAlpha * diff;
			ewmaVar = (1 - cfg.ewmaAlpha) * (ewmaVar + cfg.ewmaAlpha * diff * diff);
		}

		// Lead-flip tracker: ignore exact 0.50; crossing flips reset counter.
		if (p !== 0.5) {
			const side = p > 0.5 ? 1 : -1;
			if (prevSide !== 0 && side !== prevSide) {
				barsSinceLeadFlip = 0;
			} else if (Number.isFinite(barsSinceLeadFlip)) {
				barsSinceLeadFlip += 1;
			}
			prevSide = side;
		} else if (Number.isFinite(barsSinceLeadFlip)) {
			barsSinceLeadFlip += 1;
		}

		// Jump detection + Hawkes + decaying Page CUSUM.
		const isJump =
			Math.abs(lastDp) >= cfg.jumpThreshold || (z !== null && Math.abs(z) >= 3);
		if (isJump) {
			barsSinceJump = 0;
		} else if (Number.isFinite(barsSinceJump)) {
			barsSinceJump += 1;
		}
		hawkesLambda =
			cfg.hawkesBaseline +
			(hawkesLambda - cfg.hawkesBaseline) * Math.exp(-cfg.hawkesDecayPerBar) +
			(isJump ? cfg.hawkesJumpAlpha : 0);
		if (z !== null) {
			cusumUp = Math.max(0, cusumUp * cfg.cusumDecay + z - cfg.cusumSlack);
			cusumDown = Math.max(0, cusumDown * cfg.cusumDecay - z - cfg.cusumSlack);
		}

		// Trend & efficiency ratio over retained 32-bar logit / 31-return window.
		const oldestIdx = logitCount < LOGIT_RING_CAPACITY ? 0 : logitHead;
		const xOldest = logitBuf[oldestIdx] as number;
		const netDrift = x - xOldest;
		let sumAbs = 0;
		let rv = 0;
		let bvSum = 0;
		for (let i = 0; i < retCount; i++) {
			const r = retBuf[(retHead + i) % RET_RING_CAPACITY] as number;
			const ar = Math.abs(r);
			sumAbs += ar;
			rv += r * r;
			if (i > 0) {
				const prevR = retBuf[(retHead + i - 1) % RET_RING_CAPACITY] as number;
				bvSum += ar * Math.abs(prevR);
			}
		}
		const er = sumAbs > 1e-12 ? clamp(Math.abs(netDrift) / sumAbs, 0, 1) : 0;
		const trendScore = clamp(
			er * Math.tanh(netDrift / Math.max(1e-9, cfg.logitTrendScale)),
			-1,
			1,
		);

		// Variance ratio (5-bar) & lag-1 autocorrelation.
		const var1 =
			retCount >= 4
				? ringVariance(retBuf, retHead, retCount, RET_RING_CAPACITY)
				: 0;
		let vr5: number | null = null;
		if (retCount >= 10 && var1 > 1e-18) {
			const fiveCount = retCount - 4;
			for (let j = 0; j < fiveCount; j++) {
				let acc = 0;
				for (let k = 0; k < 5; k++) {
					acc += retBuf[(retHead + j + k) % RET_RING_CAPACITY] as number;
				}
				vr5Buf[j] = acc;
			}
			const var5 = ringVariance(vr5Buf, 0, fiveCount, RET_RING_CAPACITY);
			vr5 = var5 / (5 * var1);
		}
		let rho1: number | null = null;
		if (retCount >= 4 && var1 > 1e-18) {
			let sumR = 0;
			for (let i = 0; i < retCount; i++) {
				sumR += retBuf[(retHead + i) % RET_RING_CAPACITY] as number;
			}
			const meanR = sumR / retCount;
			let cov = 0;
			for (let i = 1; i < retCount; i++) {
				const rCurr =
					(retBuf[(retHead + i) % RET_RING_CAPACITY] as number) - meanR;
				const rPrev =
					(retBuf[(retHead + i - 1) % RET_RING_CAPACITY] as number) - meanR;
				cov += rCurr * rPrev;
			}
			rho1 = clamp(cov / (retCount - 1) / var1, -1, 1);
		}

		const reversionScore = clamp(
			0.4 * (vr5 !== null ? clamp(1 - vr5, 0, 1) : 0) +
				0.35 * (rho1 !== null ? clamp(-rho1, 0, 1) : 0) +
				0.25 * (z !== null ? clamp(Math.abs(z) / 3, 0, 1) : 0),
			0,
			1,
		);

		const bnsJump =
			retCount >= 2 && rv > 1e-18 ? clamp(1 - (HALF_PI * bvSum) / rv, 0, 1) : 0;
		const stepJump = clamp(
			Math.abs(lastDp) / Math.max(1e-9, 2 * cfg.jumpThreshold),
			0,
			1,
		);
		const hawkesComp = clamp(
			(hawkesLambda - cfg.hawkesBaseline) / Math.max(1e-9, cfg.hawkesSatRate),
			0,
			1,
		);
		const cusumComp = clamp(
			Math.max(cusumUp, cusumDown) / Math.max(1e-9, cfg.cusumSat),
			0,
			1,
		);
		const shockProb = clamp(
			0.4 * hawkesComp + 0.3 * cusumComp + 0.2 * bnsJump + 0.1 * stepJump,
			0,
			1,
		);

		const externalFairBasisCents = computeExternalFairBasisCents(
			p,
			obs.observedAtMs,
			obs.externalFair,
			cfg.maxExternalFairAgeMs,
		);

		const warmedUp = sampleCount >= cfg.minWarmupBars;
		let regime: PricingRegime = "stationary_chop";
		if (warmedUp) {
			const absTrend = Math.abs(trendScore);
			const absDp = Math.abs(lastDp);
			if (
				p < cfg.blowoutLowProb ||
				p > cfg.blowoutHighProb ||
				(absTrend >= cfg.blowoutTrendThreshold &&
					er >= cfg.blowoutEfficiencyThreshold)
			) {
				regime = "one_way_blowout";
			} else if (
				(barsSinceJump <= 3 ||
					absDp >= cfg.jumpThreshold ||
					shockProb >= 0.55) &&
				(reversionScore >= cfg.reversionThreshold ||
					(absDp >= cfg.jumpThreshold && absTrend < cfg.trendThreshold))
			) {
				regime = "post_shock_overshoot";
			} else if (
				barsSinceLeadFlip <= cfg.leadFlipLookbackBars &&
				Math.abs(p - 0.5) <= cfg.leadFlipBandProb &&
				(absTrend >= 0.175 || shockProb >= 0.25 || barsSinceLeadFlip <= 2)
			) {
				regime = "lead_flip_inflection";
			} else if (
				absTrend >= cfg.trendThreshold &&
				er >= cfg.efficiencyThreshold
			) {
				regime = "momentum_continuation";
			} else {
				regime = "stationary_chop";
			}
		}

		const margin = barBoundaryMargin({
			regime,
			p,
			trendScore,
			er,
			reversionScore,
			shockProb,
			lastDp,
			barsSinceJump,
			cfg,
		});
		const confidence = warmedUp
			? clamp(Math.min(1, sampleCount / 30) * (0.4 + 0.6 * margin), 0, 1)
			: 0;

		lastObservedAtMs = obs.observedAtMs;
		lastPrice = p;
		lastLogit = x;

		return {
			regime,
			trendScore,
			reversionScore,
			shockProb,
			confidence,
			warmedUp,
			externalFairBasisCents,
		};
	}

	return { observe, reset };
}

/** Sequential prefix-invariant batch helper over causal bars. */
export function classifyPricingRegimeSeries(
	bars: readonly PricingRegimeBarObservation[],
	configOverrides?: Partial<PricingRegimeConfig>,
): PricingRegimeSignal[] {
	const classifier = createPricingRegimeClassifier(configOverrides);
	return bars.map((bar) => classifier.observe(bar));
}

/**
 * Stateless defensive adapter over a `StreamingFeatureSnapshot`.
 * Applies strict `sampleCount >= minWarmupBars` (15), never `StreamingFeatureEngine`'s
 * 5-sample flag, and preserves exact `(pHat - mid) * 100` external-fair sign.
 */
export function classifyPricingRegimeFromSnapshot(
	snapshot: StreamingFeatureSnapshot | null | undefined,
	externalFair?: PricingRegimeExternalFair | null | undefined,
	configOverrides?: Partial<PricingRegimeConfig>,
): PricingRegimeSignal {
	const cfg = resolveConfig(configOverrides);
	if (
		!snapshot ||
		snapshot.mid === null ||
		!isFiniteNumber(snapshot.mid) ||
		snapshot.mid <= 0 ||
		snapshot.mid >= 1
	) {
		return neutralSignal(null);
	}
	const mid = snapshot.mid;
	const externalFairBasisCents =
		externalFair !== undefined
			? snapshot.observedAtMs !== null
				? computeExternalFairBasisCents(
						mid,
						snapshot.observedAtMs,
						externalFair,
						cfg.maxExternalFairAgeMs,
					)
				: null
			: isFiniteNumber(snapshot.externalFairBasisCents)
				? snapshot.externalFairBasisCents
				: null;

	const warmedUp =
		isFiniteNumber(snapshot.sampleCount) &&
		snapshot.sampleCount >= cfg.minWarmupBars;

	const er = isFiniteNumber(snapshot.efficiencyRatio)
		? clamp(snapshot.efficiencyRatio, 0, 1)
		: 0;
	const shortDrift = isFiniteNumber(snapshot.logitReturn30s)
		? snapshot.logitReturn30s
		: isFiniteNumber(snapshot.logitReturn5s)
			? snapshot.logitReturn5s
			: isFiniteNumber(snapshot.logitReturn1s)
				? snapshot.logitReturn1s
				: 0;
	let longDrift = shortDrift;
	for (const candidate of [snapshot.logitReturn2m, snapshot.logitReturn10m]) {
		if (
			isFiniteNumber(candidate) &&
			Math.abs(candidate) > Math.abs(longDrift)
		) {
			longDrift = candidate;
		}
	}
	const trendScore = clamp(
		er * Math.tanh(longDrift / Math.max(1e-9, cfg.logitTrendScale)),
		-1,
		1,
	);

	const vr5 = isFiniteNumber(snapshot.varianceRatio5)
		? snapshot.varianceRatio5
		: null;
	const zDislocation = isFiniteNumber(snapshot.zDislocation)
		? snapshot.zDislocation
		: null;
	const reversionScore = clamp(
		0.6 * (vr5 !== null ? clamp(1 - vr5, 0, 1) : 0) +
			0.4 *
				(zDislocation !== null ? clamp(Math.abs(zDislocation) / 3, 0, 1) : 0),
		0,
		1,
	);

	const hawkesComp = isFiniteNumber(snapshot.hawkesLambda)
		? clamp(
				(snapshot.hawkesLambda - cfg.snapshotHawkesBaseline) /
					Math.max(1e-9, cfg.snapshotHawkesSat),
				0,
				1,
			)
		: 0;
	const cusumMax = Math.max(
		isFiniteNumber(snapshot.cusumUp) ? snapshot.cusumUp : 0,
		isFiniteNumber(snapshot.cusumDown) ? snapshot.cusumDown : 0,
	);
	const cusumComp = clamp(cusumMax / Math.max(1e-9, cfg.cusumSat), 0, 1);
	const bnsJump = isFiniteNumber(snapshot.jumpRatio)
		? clamp(snapshot.jumpRatio, 0, 1)
		: 0;
	const shockProb = clamp(
		0.45 * hawkesComp + 0.3 * cusumComp + 0.25 * bnsJump,
		0,
		1,
	);

	let regime: PricingRegime = "stationary_chop";
	if (warmedUp) {
		const absTrend = Math.abs(trendScore);
		if (
			mid < cfg.blowoutLowProb ||
			mid > cfg.blowoutHighProb ||
			(absTrend >= cfg.blowoutTrendThreshold &&
				er >= cfg.blowoutEfficiencyThreshold)
		) {
			regime = "one_way_blowout";
		} else if (shockProb >= 0.55 && reversionScore >= cfg.reversionThreshold) {
			regime = "post_shock_overshoot";
		} else if (
			Math.abs(mid - 0.5) <= SNAPSHOT_LEAD_FLIP_BAND &&
			(shockProb >= 0.35 ||
				(zDislocation !== null && Math.abs(zDislocation) >= 2))
		) {
			regime = "lead_flip_inflection";
		} else if (
			absTrend >= cfg.trendThreshold &&
			er >= cfg.efficiencyThreshold
		) {
			regime = "momentum_continuation";
		} else {
			regime = "stationary_chop";
		}
	}

	const margin = snapshotBoundaryMargin({
		regime,
		mid,
		trendScore,
		er,
		reversionScore,
		shockProb,
		zDislocation,
		cfg,
	});
	const confidence = warmedUp
		? clamp(Math.min(1, snapshot.sampleCount / 30) * (0.4 + 0.6 * margin), 0, 1)
		: 0;

	return {
		regime,
		trendScore,
		reversionScore,
		shockProb,
		confidence,
		warmedUp,
		externalFairBasisCents,
	};
}

export function pricingRegimeActionPosture(
	signal: PricingRegimeSignal,
): PricingRegimeActionPosture {
	return !signal.warmedUp || signal.regime !== "stationary_chop"
		? "freeze_openings"
		: "allow_if_anchored_or_ev_positive";
}

export function isPricingRegimeToxic(signal: PricingRegimeSignal): boolean {
	return pricingRegimeActionPosture(signal) === "freeze_openings";
}
