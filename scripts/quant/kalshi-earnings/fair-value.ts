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
