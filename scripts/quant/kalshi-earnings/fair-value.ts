// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/fair-value.ts
 * Purpose: Pure point-in-time peer mention base-rate estimator, logit fair-value anchor, and L2 microstructure / toxic-flow feature calculations.
 * Scope: Shared by backtest simulation and live shadow capture so live == replay (feature parity invariant). Zero I/O, zero clocks.
 * Invariants:
 *   - STRICT_PIT — buildPeerMentionBaseRate excludes every record where settledAtMs >= nowMs or callStartMs >= nowMs or eventTicker === excludeEventTicker.
 *   - PROB_BOUNDS — probabilities stay strictly clamped inside [0.005, 0.995] before logit transforms.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/edge3-spec-evaluation, https://poly.cognidao.org/knowledge/prediction-market-patterns-indicators
 * @internal
 */

import { normalizeMentionWord } from "./calendar";

const PROB_MIN = 0.005;
const PROB_MAX = 0.995;
const MS_PER_DAY = 86_400_000;

export interface SettledMentionObservation {
	readonly eventTicker: string;
	readonly symbol: string;
	readonly normalizedWord: string;
	readonly callStartMs: number;
	readonly settledAtMs: number;
	readonly resultYes: boolean;
}

export interface PeerMentionRateEstimate {
	readonly normalizedWord: string;
	readonly windowDays: number;
	readonly peerSampleCount: number;
	readonly peerHitCount: number;
	readonly shrunkPeerRateYes: number;
	readonly globalPriorRateYes: number;
	readonly priorCompanySampleCount: number;
	readonly priorCompanyMentioned: boolean | null;
}

export interface MentionFairValueInput {
	readonly yesMid: number;
	readonly refNoPrice: number;
	readonly peerEstimate: PeerMentionRateEstimate | null;
	readonly peerWeight: number;
	readonly structuralYesBiasLogit: number;
	readonly bestYesBidSize: number;
	readonly bestNoBidSize: number;
	readonly spreadCents: number;
	readonly recentYesTakerShares: number;
	readonly recentYesMidJumpCents: number;
}

export interface MentionFairValueOutput {
	readonly pHatYes: number;
	readonly pHatNo: number;
	readonly noEdgeCents: number;
	readonly bookImbalance: number;
	readonly stoikovYesMicro: number;
	readonly spreadCents: number;
	readonly recentYesTakerShares: number;
	readonly recentYesMidJumpCents: number;
	readonly peerSampleCount: number;
}

export function clampProb(p: number): number {
	if (!Number.isFinite(p)) return 0.5;
	return Math.max(PROB_MIN, Math.min(PROB_MAX, p));
}

export function logit(p: number): number {
	const c = clampProb(p);
	return Math.log(c / (1 - c));
}

export function sigmoid(x: number): number {
	if (!Number.isFinite(x)) return 0.5;
	if (x >= 30) return 1 - 1e-13;
	if (x <= -30) return 1e-13;
	return 1 / (1 + Math.exp(-x));
}

/**
 * Compute rolling PIT peer mention rate across `windowDays` with Empirical-Bayes
 * Beta shrinkage toward the global PIT settled base rate (zero look-ahead).
 */
export function buildPeerMentionBaseRate(args: {
	readonly settledHistory: readonly SettledMentionObservation[];
	readonly word: string;
	readonly companySymbol: string;
	readonly excludeEventTicker: string;
	readonly nowMs: number;
	readonly windowDays: number;
	readonly priorStrength?: number;
	readonly fallbackGlobalPriorYes?: number;
}): PeerMentionRateEstimate {
	const normalizedWord = normalizeMentionWord(args.word);
	const symbol = args.companySymbol.trim().toUpperCase();
	const excludeEvent = args.excludeEventTicker.trim().toUpperCase();
	const windowStartMs = args.nowMs - args.windowDays * MS_PER_DAY;
	const priorStrength = Math.max(0.5, args.priorStrength ?? 10);

	let globalCount = 0;
	let globalHits = 0;
	let peerCount = 0;
	let peerHits = 0;
	let latestCompanyCallMs = -1;
	let latestCompanyHit: boolean | null = null;
	let companyCount = 0;

	for (const obs of args.settledHistory) {
		// Strictly point-in-time: outcome must already be settled before decision time.
		if (obs.settledAtMs >= args.nowMs || obs.callStartMs >= args.nowMs) {
			continue;
		}
		if (obs.eventTicker === excludeEvent) continue;
		if (obs.callStartMs >= windowStartMs) {
			globalCount += 1;
			if (obs.resultYes) globalHits += 1;
			if (obs.normalizedWord === normalizedWord) {
				peerCount += 1;
				if (obs.resultYes) peerHits += 1;
			}
		}
		if (obs.symbol === symbol && obs.normalizedWord === normalizedWord) {
			companyCount += 1;
			if (obs.callStartMs > latestCompanyCallMs) {
				latestCompanyCallMs = obs.callStartMs;
				latestCompanyHit = obs.resultYes;
			}
		}
	}

	const globalPriorRateYes =
		globalCount >= 20
			? clampProb(globalHits / globalCount)
			: clampProb(args.fallbackGlobalPriorYes ?? 0.5);
	const shrunkPeerRateYes = clampProb(
		(peerHits + priorStrength * globalPriorRateYes) /
			(peerCount + priorStrength),
	);

	return {
		normalizedWord,
		windowDays: args.windowDays,
		peerSampleCount: peerCount,
		peerHitCount: peerHits,
		shrunkPeerRateYes,
		globalPriorRateYes,
		priorCompanySampleCount: companyCount,
		priorCompanyMentioned: latestCompanyHit,
	};
}

/**
 * Compute calibrated logit-space fair value and shared L2/flow microstructure features.
 */
export function computeMentionFairValue(
	input: MentionFairValueInput,
): MentionFairValueOutput {
	const yesMid = clampProb(input.yesMid);
	const marketLogit = logit(yesMid);
	const hasPeer =
		input.peerEstimate !== null && input.peerEstimate.peerSampleCount >= 3;
	// Confidence-scaled blend weight so thin peer pools shrink gently toward market mid.
	const effectivePeerWeight =
		hasPeer && input.peerEstimate
			? Math.max(0, Math.min(0.6, input.peerWeight)) *
				(input.peerEstimate.peerSampleCount /
					(input.peerEstimate.peerSampleCount + 12))
			: 0;
	const peerLogit =
		hasPeer && input.peerEstimate
			? logit(input.peerEstimate.shrunkPeerRateYes)
			: marketLogit;

	const rawLogit =
		(1 - effectivePeerWeight) * marketLogit +
		effectivePeerWeight * peerLogit -
		input.structuralYesBiasLogit;
	const pHatYes = clampProb(sigmoid(rawLogit));
	const pHatNo = 1 - pHatYes;
	const noEdgeCents = (pHatNo - input.refNoPrice) * 100;

	const yesSize = Math.max(0, input.bestYesBidSize);
	const noSize = Math.max(0, input.bestNoBidSize);
	const denom = yesSize + noSize;
	const bookImbalance = denom > 0 ? (yesSize - noSize) / denom : 0;
	const yesAsk = Math.min(
		PROB_MAX,
		Math.max(yesMid + input.spreadCents / 200, yesMid),
	);
	const yesBid = Math.max(
		PROB_MIN,
		Math.min(yesMid - input.spreadCents / 200, yesMid),
	);
	const stoikovYesMicro =
		denom > 0 ? (yesBid * noSize + yesAsk * yesSize) / denom : yesMid;

	return {
		pHatYes,
		pHatNo,
		noEdgeCents,
		bookImbalance,
		stoikovYesMicro,
		spreadCents: input.spreadCents,
		recentYesTakerShares: input.recentYesTakerShares,
		recentYesMidJumpCents: input.recentYesMidJumpCents,
		peerSampleCount: input.peerEstimate?.peerSampleCount ?? 0,
	};
}

interface IndexedObservation extends SettledMentionObservation {
	readonly sortedIdx: number;
}

export interface SettledMentionIndex {
	readonly sorted: readonly SettledMentionObservation[];
	readonly callStartMsList: readonly number[];
	readonly prefixHits: readonly number[];
	readonly prefixMaxSettled: readonly number[];
	readonly byEvent: ReadonlyMap<string, readonly IndexedObservation[]>;
	readonly byWord: ReadonlyMap<string, readonly SettledMentionObservation[]>;
	readonly bySymbolWord: ReadonlyMap<
		string,
		readonly SettledMentionObservation[]
	>;
}

function lowerBound(arr: readonly number[], target: number): number {
	let lo = 0;
	let hi = arr.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((arr[mid] ?? Number.POSITIVE_INFINITY) < target) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

/**
 * Build a pure O(log N) PIT index over settled observations whose lookup results
 * are bit-for-bit identical to scanning `buildPeerMentionBaseRate`.
 */
export function createSettledMentionIndex(
	settledHistory: readonly SettledMentionObservation[],
): SettledMentionIndex {
	const sorted = [...settledHistory].sort(
		(a, b) => a.callStartMs - b.callStartMs,
	);
	const n = sorted.length;
	const callStartMsList = new Array<number>(n);
	const prefixHits = new Array<number>(n + 1);
	const prefixMaxSettled = new Array<number>(n);
	prefixHits[0] = 0;

	const byEvent = new Map<string, IndexedObservation[]>();
	const byWord = new Map<string, SettledMentionObservation[]>();
	const bySymbolWord = new Map<string, SettledMentionObservation[]>();

	let runningMaxSettled = Number.NEGATIVE_INFINITY;
	for (let i = 0; i < n; i++) {
		const obs = sorted[i] as SettledMentionObservation;
		callStartMsList[i] = obs.callStartMs;
		prefixHits[i + 1] = (prefixHits[i] ?? 0) + (obs.resultYes ? 1 : 0);
		if (obs.settledAtMs > runningMaxSettled) {
			runningMaxSettled = obs.settledAtMs;
		}
		prefixMaxSettled[i] = runningMaxSettled;

		let evList = byEvent.get(obs.eventTicker);
		if (!evList) {
			evList = [];
			byEvent.set(obs.eventTicker, evList);
		}
		evList.push({ ...obs, sortedIdx: i });

		let wList = byWord.get(obs.normalizedWord);
		if (!wList) {
			wList = [];
			byWord.set(obs.normalizedWord, wList);
		}
		wList.push(obs);

		const swKey = `${obs.symbol}\0${obs.normalizedWord}`;
		let swList = bySymbolWord.get(swKey);
		if (!swList) {
			swList = [];
			bySymbolWord.set(swKey, swList);
		}
		swList.push(obs);
	}

	return {
		sorted,
		callStartMsList,
		prefixHits,
		prefixMaxSettled,
		byEvent,
		byWord,
		bySymbolWord,
	};
}

/**
 * Indexed PIT peer mention rate estimator returning identical output to
 * `buildPeerMentionBaseRate` while avoiding full-history scans per decision tick.
 */
export function buildPeerMentionBaseRateIndexed(args: {
	readonly index: SettledMentionIndex;
	readonly word: string;
	readonly companySymbol: string;
	readonly excludeEventTicker: string;
	readonly nowMs: number;
	readonly windowDays: number;
	readonly priorStrength?: number;
	readonly fallbackGlobalPriorYes?: number;
}): PeerMentionRateEstimate {
	const normalizedWord = normalizeMentionWord(args.word);
	const symbol = args.companySymbol.trim().toUpperCase();
	const excludeEvent = args.excludeEventTicker.trim().toUpperCase();
	const windowStartMs = args.nowMs - args.windowDays * MS_PER_DAY;
	const priorStrength = Math.max(0.5, args.priorStrength ?? 10);
	const { index } = args;

	const startIdx = lowerBound(index.callStartMsList, windowStartMs);
	const endIdx = lowerBound(index.callStartMsList, args.nowMs);
	const safeEnd = lowerBound(index.prefixMaxSettled, args.nowMs);
	const fastEnd = Math.min(endIdx, safeEnd);

	let globalCount = 0;
	let globalHits = 0;

	if (fastEnd > startIdx) {
		globalCount = fastEnd - startIdx;
		globalHits =
			(index.prefixHits[fastEnd] ?? 0) - (index.prefixHits[startIdx] ?? 0);
		const excluded = index.byEvent.get(excludeEvent);
		if (excluded) {
			for (const obs of excluded) {
				if (obs.sortedIdx >= startIdx && obs.sortedIdx < fastEnd) {
					globalCount -= 1;
					if (obs.resultYes) globalHits -= 1;
				}
			}
		}
	}

	const tailStart = Math.max(startIdx, fastEnd);
	for (let i = tailStart; i < endIdx; i++) {
		const obs = index.sorted[i] as SettledMentionObservation;
		if (obs.settledAtMs >= args.nowMs || obs.callStartMs >= args.nowMs) {
			continue;
		}
		if (obs.eventTicker === excludeEvent) continue;
		if (obs.callStartMs >= windowStartMs) {
			globalCount += 1;
			if (obs.resultYes) globalHits += 1;
		}
	}

	let peerCount = 0;
	let peerHits = 0;
	const wordObs = index.byWord.get(normalizedWord);
	if (wordObs) {
		for (const obs of wordObs) {
			if (obs.settledAtMs >= args.nowMs || obs.callStartMs >= args.nowMs) {
				continue;
			}
			if (obs.eventTicker === excludeEvent) continue;
			if (obs.callStartMs >= windowStartMs) {
				peerCount += 1;
				if (obs.resultYes) peerHits += 1;
			}
		}
	}

	let companyCount = 0;
	let latestCompanyCallMs = -1;
	let latestCompanyHit: boolean | null = null;
	const swObs = index.bySymbolWord.get(`${symbol}\0${normalizedWord}`);
	if (swObs) {
		for (const obs of swObs) {
			if (obs.settledAtMs >= args.nowMs || obs.callStartMs >= args.nowMs) {
				continue;
			}
			if (obs.eventTicker === excludeEvent) continue;
			companyCount += 1;
			if (obs.callStartMs > latestCompanyCallMs) {
				latestCompanyCallMs = obs.callStartMs;
				latestCompanyHit = obs.resultYes;
			}
		}
	}

	const globalPriorRateYes =
		globalCount >= 20
			? clampProb(globalHits / globalCount)
			: clampProb(args.fallbackGlobalPriorYes ?? 0.5);
	const shrunkPeerRateYes = clampProb(
		(peerHits + priorStrength * globalPriorRateYes) /
			(peerCount + priorStrength),
	);

	return {
		normalizedWord,
		windowDays: args.windowDays,
		peerSampleCount: peerCount,
		peerHitCount: peerHits,
		shrunkPeerRateYes,
		globalPriorRateYes,
		priorCompanySampleCount: companyCount,
		priorCompanyMentioned: latestCompanyHit,
	};
}

export const DEFAULT_LOGIT_SHRINKAGE_GRID = [
	0, 0.01, 0.02, 0.03, 0.05, 0.08, 0.12, 0.25,
] as const;

export interface LogitShrinkageCalibrationObservation {
	readonly eventTicker: string;
	readonly yesMid: number;
	readonly peerEstimate: PeerMentionRateEstimate;
	readonly resultYes: boolean;
}

export interface LogitShrinkageGridRow {
	readonly peerWeight: number;
	readonly devCalls: number;
	readonly devMarkets: number;
	readonly meanBrier: number;
	readonly meanLogLoss: number;
	readonly brierDeltaVsMarket: number;
	readonly brierDeltaVsMarketTStat: number;
	readonly brierDeltaVsLinear25: number;
	readonly brierDeltaVsLinear25TStat: number;
	readonly peerActiveMarkets: number;
	readonly peerActiveBrierDeltaVsMarket: number;
}

export interface LogitShrinkageFitResult {
	readonly fittedPeerWeight: number;
	readonly bestPositivePeerWeight: number;
	readonly devCalls: number;
	readonly devMarkets: number;
	readonly grid: readonly LogitShrinkageGridRow[];
}

function calcBrier(pYes: number, yYes: number): number {
	const d = pYes - yYes;
	return d * d;
}

function calcLogLoss(pYes: number, yYes: number): number {
	const p = Math.max(1e-6, Math.min(1 - 1e-6, pYes));
	return -(yYes * Math.log(p) + (1 - yYes) * Math.log(1 - p));
}

function meanAndT(values: readonly number[]): {
	readonly mean: number;
	readonly tStat: number;
} {
	const n = values.length;
	if (n === 0) return { mean: 0, tStat: 0 };
	const mean = values.reduce((a, b) => a + b, 0) / n;
	if (n < 2) return { mean, tStat: 0 };
	const variance =
		values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1);
	const se = Math.sqrt(variance / n);
	return { mean, tStat: se > 1e-12 ? mean / se : 0 };
}

/**
 * Fit small logit-space peer shrinkage weight strictly on Dev observations
 * by minimizing call-clustered mean Brier score (zero Val/Lockbox look-ahead).
 */
export function fitLogitPeerShrinkageOnDev(args: {
	readonly devObservations: readonly LogitShrinkageCalibrationObservation[];
	readonly candidateWeights?: readonly number[];
	readonly structuralYesBiasLogit?: number;
}): LogitShrinkageFitResult {
	const weights = [
		...new Set(
			(args.candidateWeights ?? DEFAULT_LOGIT_SHRINKAGE_GRID).map((w) =>
				Math.max(0, Math.min(0.6, w)),
			),
		),
	].sort((a, b) => a - b);
	if (weights.length === 0) weights.push(0);
	const bias = args.structuralYesBiasLogit ?? 0;

	const obsByCall = new Map<string, LogitShrinkageCalibrationObservation[]>();
	for (const obs of args.devObservations) {
		let list = obsByCall.get(obs.eventTicker);
		if (!list) {
			list = [];
			obsByCall.set(obs.eventTicker, list);
		}
		list.push(obs);
	}

	const devCalls = obsByCall.size;
	const devMarkets = args.devObservations.length;
	const grid: LogitShrinkageGridRow[] = [];

	for (const peerWeight of weights) {
		const callBriers: number[] = [];
		const callLogLosses: number[] = [];
		const callDiffMarket: number[] = [];
		const callDiffLinear25: number[] = [];
		let peerActiveMarkets = 0;
		let peerActiveDiffSum = 0;

		for (const callObs of obsByCall.values()) {
			let bSum = 0;
			let llSum = 0;
			let dmSum = 0;
			let dlSum = 0;
			for (const obs of callObs) {
				const yYes = obs.resultYes ? 1 : 0;
				const yesMid = clampProb(obs.yesMid);
				const fv = computeMentionFairValue({
					yesMid,
					refNoPrice: 1 - yesMid,
					peerEstimate: obs.peerEstimate,
					peerWeight,
					structuralYesBiasLogit: bias,
					bestYesBidSize: 0,
					bestNoBidSize: 0,
					spreadCents: 0,
					recentYesTakerShares: 0,
					recentYesMidJumpCents: 0,
				});
				const bModel = calcBrier(fv.pHatYes, yYes);
				const bMarket = calcBrier(yesMid, yYes);
				const linear25 = clampProb(
					0.75 * yesMid + 0.25 * obs.peerEstimate.shrunkPeerRateYes,
				);
				const bLinear25 = calcBrier(linear25, yYes);
				bSum += bModel;
				llSum += calcLogLoss(fv.pHatYes, yYes);
				dmSum += bModel - bMarket;
				dlSum += bModel - bLinear25;
				if (obs.peerEstimate.peerSampleCount >= 3) {
					peerActiveMarkets += 1;
					peerActiveDiffSum += bModel - bMarket;
				}
			}
			const k = callObs.length;
			callBriers.push(bSum / k);
			callLogLosses.push(llSum / k);
			callDiffMarket.push(dmSum / k);
			callDiffLinear25.push(dlSum / k);
		}

		const bStats = meanAndT(callBriers);
		const llStats = meanAndT(callLogLosses);
		const dmStats = meanAndT(callDiffMarket);
		const dlStats = meanAndT(callDiffLinear25);

		grid.push({
			peerWeight,
			devCalls,
			devMarkets,
			meanBrier: bStats.mean,
			meanLogLoss: llStats.mean,
			brierDeltaVsMarket: dmStats.mean,
			brierDeltaVsMarketTStat: dmStats.tStat,
			brierDeltaVsLinear25: dlStats.mean,
			brierDeltaVsLinear25TStat: dlStats.tStat,
			peerActiveMarkets,
			peerActiveBrierDeltaVsMarket:
				peerActiveMarkets > 0 ? peerActiveDiffSum / peerActiveMarkets : 0,
		});
	}

	let best = grid[0] as LogitShrinkageGridRow;
	for (const row of grid.slice(1)) {
		if (
			row.meanBrier < best.meanBrier - 1e-12 ||
			(Math.abs(row.meanBrier - best.meanBrier) <= 1e-12 &&
				row.peerWeight < best.peerWeight)
		) {
			best = row;
		}
	}

	const positiveRows = grid.filter((r) => r.peerWeight > 0);
	let bestPos = positiveRows[0] ?? best;
	for (const row of positiveRows.slice(1)) {
		if (
			row.meanBrier < bestPos.meanBrier - 1e-12 ||
			(Math.abs(row.meanBrier - bestPos.meanBrier) <= 1e-12 &&
				row.peerWeight < bestPos.peerWeight)
		) {
			bestPos = row;
		}
	}

	return {
		fittedPeerWeight: best.peerWeight,
		bestPositivePeerWeight: bestPos.peerWeight,
		devCalls,
		devMarkets,
		grid,
	};
}
