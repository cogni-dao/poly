// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/fair-value/calibration`
 * Purpose: Pure proper-scoring out-of-sample calibration harness (Brier, log-loss,
 *   BSS, reliability bins, ECE, chronological event-grouped DEV/VAL/HOLDOUT splits,
 *   event-clustered paired t-stats with Bonferroni correction, and anti-false-kill
 *   scoped verdicts).
 * Scope: Zero I/O, zero `node:*`, zero clocks, relative `./` imports only.
 * Invariants:
 *   - ZERO_EVENT_OVERLAP — splits group strictly by `eventId` using max `eventEndMs`.
 *   - ANTI_FALSE_KILL — emits only `MODEL_BEAT_MARKET | UNPROVEN | BASELINE_REJECTED`,
 *     never `PARKED` or `DOMAIN_KILLED`.
 *   - FORECAST_NOT_TRADE_EDGE — notes explicitly that Brier/log-loss alone never
 *     approves live capital without positive net-of-fee trade P&L.
 * Side-effects: none.
 * Links: work/items/story.5074, https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @public
 */

import { blendLogOddsProbs, clampProb, normInv } from "./math";

export type CalibrationSplitName = "DEV" | "VAL" | "HOLDOUT";

export type FairValueCalibrationVerdict =
	| "MODEL_BEAT_MARKET"
	| "UNPROVEN"
	| "BASELINE_REJECTED";

export interface VenueFeeDescriptor {
	readonly rate: number;
	readonly exponent: number;
	readonly takerOnly: boolean;
}

export interface CalibrationObservation {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventEndMs: number;
	readonly modelProb: number;
	readonly marketProb: number;
	readonly outcome: 0 | 1;
	readonly feeDescriptor?: VenueFeeDescriptor | null;
	readonly halfSpreadPenalty?: number;
}

export interface SplitObservation extends CalibrationObservation {
	readonly split: CalibrationSplitName;
}

export interface CalibrationSplitRatios {
	readonly dev: number;
	readonly val: number;
	readonly holdout: number;
}

export interface ReliabilityBin {
	readonly binIndex: number;
	readonly lower: number;
	readonly upper: number;
	readonly count: number;
	readonly meanPred: number | null;
	readonly empiricalRate: number | null;
}

export interface SplitCalibrationMetrics {
	readonly nObservations: number;
	readonly nEvents: number;
	readonly modelBrier: number | null;
	readonly marketBrier: number | null;
	/** Positive means model beat market (`marketBrier - modelBrier > 0`). */
	readonly brierDelta: number | null;
	/** `1 - modelBrier / marketBrier`; positive means model beat market. */
	readonly brierSkillScore: number | null;
	readonly modelLogLoss: number | null;
	readonly marketLogLoss: number | null;
	/** Positive means model beat market (`marketLogLoss - modelLogLoss > 0`). */
	readonly logLossDelta: number | null;
	readonly brierEventTStat: number | null;
	readonly logLossEventTStat: number | null;
	readonly eceModel: number | null;
	readonly eceMarket: number | null;
	readonly bins: readonly ReliabilityBin[];
}

export interface FairValueCalibrationOptions {
	readonly modelId: string;
	readonly modelSemver: string;
	readonly testedScope: string;
	readonly notTested: string;
	readonly trialCount?: number;
	readonly minEvents?: number;
	readonly zFloor?: number;
	readonly clipEps?: number;
	readonly binCount?: number;
	readonly splitRatios?: CalibrationSplitRatios;
}

export interface FairValueCalibrationReport {
	readonly modelId: string;
	readonly modelSemver: string;
	readonly testedScope: string;
	readonly notTested: string;
	readonly trialCount: number;
	readonly minEvents: number;
	readonly tBonf: number;
	readonly overlapCount: number;
	readonly overall: SplitCalibrationMetrics;
	readonly splits: Readonly<
		Record<CalibrationSplitName, SplitCalibrationMetrics>
	>;
	readonly verdict: FairValueCalibrationVerdict;
	readonly tradeEdgeNote: string;
}

export const DEFAULT_SPLIT_RATIOS: CalibrationSplitRatios = Object.freeze({
	dev: 0.5,
	val: 0.25,
	holdout: 0.25,
});

export function computeBrierScore(prob: number, outcome: 0 | 1): number {
	const p = clampProb(prob);
	const diff = p - outcome;
	return diff * diff;
}

export function computeLogLoss(
	prob: number,
	outcome: 0 | 1,
	clipEps = 1e-6,
): number {
	const rawEps = Number.isFinite(clipEps) ? clipEps : 1e-6;
	const safeEps = Math.min(0.49, Math.max(1e-6, rawEps));
	const p = clampProb(prob, safeEps, 1 - safeEps);
	return outcome === 1 ? -Math.log(p) : -Math.log(1 - p);
}

/** Exact Polymarket Intl per-share fee rounded to 5 decimals; makers pay 0 when `takerOnly`. */
export function computePolymarketPerShareFee(
	price: number,
	fee: VenueFeeDescriptor,
	executionMode: "maker" | "taker",
): number {
	if (executionMode === "maker" && fee.takerOnly) return 0;
	if (
		!Number.isFinite(price) ||
		!Number.isFinite(fee.rate) ||
		!Number.isFinite(fee.exponent) ||
		fee.rate <= 0
	) {
		return 0;
	}
	const p = Math.min(1, Math.max(0, price));
	const raw = fee.rate * (p * (1 - p)) ** fee.exponent;
	if (!Number.isFinite(raw) || raw <= 0) return 0;
	return Math.round(raw * 100_000) / 100_000;
}

export function computeBrierSkillScore(
	modelBrier: number,
	marketBrier: number,
): number | null {
	if (
		!Number.isFinite(modelBrier) ||
		!Number.isFinite(marketBrier) ||
		marketBrier <= 0
	) {
		return null;
	}
	return 1 - modelBrier / marketBrier;
}

/** One-sided Bonferroni z-threshold `max(zFloor, Phi^-1(1 - 0.05 / N))`. */
export function bonferroniTThreshold(trialCount: number, zFloor = 2): number {
	const raw = Number.isFinite(trialCount) ? trialCount : 1;
	const n = Math.min(1e9, Math.max(1, Math.floor(raw)));
	const floor = Number.isFinite(zFloor) ? zFloor : 2;
	return Math.max(floor, normInv(1 - 0.05 / n));
}

function compareString(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Group strictly by `eventId` using max `eventEndMs`, sort chronologically with
 * deterministic `(eventEndMs ASC, eventId ASC)` tie-break, and assign disjoint
 * `DEV` / `VAL` / `HOLDOUT` splits.
 */
export function assignChronologicalEventSplits(
	observations: readonly CalibrationObservation[],
	ratios: CalibrationSplitRatios = DEFAULT_SPLIT_RATIOS,
): {
	readonly assigned: readonly SplitObservation[];
	readonly overlapCount: number;
} {
	const totalRatio = ratios.dev + ratios.val + ratios.holdout;
	if (
		!Number.isFinite(totalRatio) ||
		totalRatio <= 0 ||
		ratios.dev < 0 ||
		ratios.val < 0 ||
		ratios.holdout < 0
	) {
		throw new Error("invalid split ratios");
	}
	const eventMaxEnd = new Map<string, number>();
	for (const obs of observations) {
		const prev = eventMaxEnd.get(obs.eventId);
		if (prev === undefined || obs.eventEndMs > prev) {
			eventMaxEnd.set(obs.eventId, obs.eventEndMs);
		}
	}
	const orderedEvents = [...eventMaxEnd.entries()].sort(
		(a, b) => a[1] - b[1] || compareString(a[0], b[0]),
	);
	const nEvents = orderedEvents.length;
	const devCut = Math.floor((nEvents * ratios.dev) / totalRatio);
	const valCut = devCut + Math.floor((nEvents * ratios.val) / totalRatio);

	const splitByEvent = new Map<string, CalibrationSplitName>();
	for (let i = 0; i < nEvents; i += 1) {
		const eventId = orderedEvents[i]?.[0] as string;
		const split: CalibrationSplitName =
			i < devCut ? "DEV" : i < valCut ? "VAL" : "HOLDOUT";
		splitByEvent.set(eventId, split);
	}

	const assigned: SplitObservation[] = observations.map((obs) => ({
		...obs,
		split: splitByEvent.get(obs.eventId) ?? "HOLDOUT",
	}));

	const seenSplits = new Map<string, Set<CalibrationSplitName>>();
	for (const row of assigned) {
		let s = seenSplits.get(row.eventId);
		if (!s) {
			s = new Set();
			seenSplits.set(row.eventId, s);
		}
		s.add(row.split);
	}
	let overlapCount = 0;
	for (const s of seenSplits.values()) {
		if (s.size > 1) overlapCount += 1;
	}
	return { assigned, overlapCount };
}

export function computeCalibrationBins(
	probs: readonly number[],
	outcomes: readonly (0 | 1)[],
	binCount = 10,
): { readonly bins: readonly ReliabilityBin[]; readonly ece: number | null } {
	const rawCount = Number.isFinite(binCount) ? binCount : 10;
	const count = Math.max(1, Math.floor(rawCount));
	const n = Math.min(probs.length, outcomes.length);
	if (n === 0) return { bins: [], ece: null };

	const sumsPred = new Array<number>(count).fill(0);
	const sumsOut = new Array<number>(count).fill(0);
	const counts = new Array<number>(count).fill(0);

	for (let i = 0; i < n; i += 1) {
		const p = clampProb(probs[i] as number);
		const y = outcomes[i] as 0 | 1;
		const idx = Math.min(count - 1, Math.floor(p * count));
		counts[idx] = (counts[idx] as number) + 1;
		sumsPred[idx] = (sumsPred[idx] as number) + p;
		sumsOut[idx] = (sumsOut[idx] as number) + y;
	}

	const bins: ReliabilityBin[] = [];
	let eceSum = 0;
	for (let i = 0; i < count; i += 1) {
		const c = counts[i] as number;
		const meanPred = c > 0 ? (sumsPred[i] as number) / c : null;
		const empiricalRate = c > 0 ? (sumsOut[i] as number) / c : null;
		if (meanPred !== null && empiricalRate !== null) {
			eceSum += (c / n) * Math.abs(empiricalRate - meanPred);
		}
		bins.push({
			binIndex: i,
			lower: i / count,
			upper: (i + 1) / count,
			count: c,
			meanPred,
			empiricalRate,
		});
	}
	return { bins, ece: eceSum };
}

function eventClusteredTStat(values: readonly number[]): number | null {
	const n = values.length;
	if (n < 2) return null;
	let sum = 0;
	for (const v of values) sum += v;
	const mean = sum / n;
	let varSum = 0;
	for (const v of values) {
		const d = v - mean;
		varSum += d * d;
	}
	const sampleVar = varSum / (n - 1);
	const scale = Math.max(1, Math.abs(mean));
	if (!Number.isFinite(sampleVar) || sampleVar <= 1e-24 * scale * scale) {
		return null;
	}
	return mean / Math.sqrt(sampleVar / n);
}

function summarizeSplit(
	rows: readonly CalibrationObservation[],
	clipEps: number,
	binCount: number,
): SplitCalibrationMetrics {
	if (rows.length === 0) {
		return {
			nObservations: 0,
			nEvents: 0,
			modelBrier: null,
			marketBrier: null,
			brierDelta: null,
			brierSkillScore: null,
			modelLogLoss: null,
			marketLogLoss: null,
			logLossDelta: null,
			brierEventTStat: null,
			logLossEventTStat: null,
			eceModel: null,
			eceMarket: null,
			bins: [],
		};
	}

	let sumModelBrier = 0;
	let sumMarketBrier = 0;
	let sumModelLogLoss = 0;
	let sumMarketLogLoss = 0;
	const modelProbs: number[] = [];
	const marketProbs: number[] = [];
	const outcomes: (0 | 1)[] = [];
	const byEvent = new Map<
		string,
		{ sumBrierDiff: number; sumLogLossDiff: number; count: number }
	>();

	for (const row of rows) {
		const mb = computeBrierScore(row.modelProb, row.outcome);
		const mkb = computeBrierScore(row.marketProb, row.outcome);
		const mll = computeLogLoss(row.modelProb, row.outcome, clipEps);
		const mkll = computeLogLoss(row.marketProb, row.outcome, clipEps);
		sumModelBrier += mb;
		sumMarketBrier += mkb;
		sumModelLogLoss += mll;
		sumMarketLogLoss += mkll;
		modelProbs.push(row.modelProb);
		marketProbs.push(row.marketProb);
		outcomes.push(row.outcome);

		const cur = byEvent.get(row.eventId) ?? {
			sumBrierDiff: 0,
			sumLogLossDiff: 0,
			count: 0,
		};
		cur.sumBrierDiff += mkb - mb;
		cur.sumLogLossDiff += mkll - mll;
		cur.count += 1;
		byEvent.set(row.eventId, cur);
	}

	const n = rows.length;
	const modelBrier = sumModelBrier / n;
	const marketBrier = sumMarketBrier / n;
	const modelLogLoss = sumModelLogLoss / n;
	const marketLogLoss = sumMarketLogLoss / n;

	const eventBrierDiffs: number[] = [];
	const eventLogLossDiffs: number[] = [];
	for (const ev of byEvent.values()) {
		eventBrierDiffs.push(ev.sumBrierDiff / ev.count);
		eventLogLossDiffs.push(ev.sumLogLossDiff / ev.count);
	}

	const modelCal = computeCalibrationBins(modelProbs, outcomes, binCount);
	const marketCal = computeCalibrationBins(marketProbs, outcomes, binCount);

	return {
		nObservations: n,
		nEvents: byEvent.size,
		modelBrier,
		marketBrier,
		brierDelta: marketBrier - modelBrier,
		brierSkillScore: computeBrierSkillScore(modelBrier, marketBrier),
		modelLogLoss,
		marketLogLoss,
		logLossDelta: marketLogLoss - modelLogLoss,
		brierEventTStat: eventClusteredTStat(eventBrierDiffs),
		logLossEventTStat: eventClusteredTStat(eventLogLossDiffs),
		eceModel: modelCal.ece,
		eceMarket: marketCal.ece,
		bins: modelCal.bins,
	};
}

/**
 * Evaluate fair-value probability forecasts against market mids across disjoint
 * chronological event-grouped `DEV` / `VAL` / `HOLDOUT` splits.
 * Enforces the anti-false-kill rail: never returns `PARKED` or `DOMAIN_KILLED`.
 */
export function evaluateFairValueCalibration(
	observations: readonly CalibrationObservation[],
	options: FairValueCalibrationOptions,
): FairValueCalibrationReport {
	const rawTrials = Number.isFinite(options.trialCount)
		? (options.trialCount as number)
		: 1;
	const trialCount = Math.max(1, Math.floor(rawTrials));
	const rawMinEvents = Number.isFinite(options.minEvents)
		? (options.minEvents as number)
		: 100;
	const minEvents = Math.max(2, Math.floor(rawMinEvents));
	const zFloor = Number.isFinite(options.zFloor)
		? (options.zFloor as number)
		: 2;
	const rawClip = Number.isFinite(options.clipEps)
		? (options.clipEps as number)
		: 1e-6;
	const clipEps = Math.min(0.49, Math.max(1e-6, rawClip));
	const rawBins = Number.isFinite(options.binCount)
		? (options.binCount as number)
		: 10;
	const binCount = Math.max(1, Math.floor(rawBins));
	const tBonf = bonferroniTThreshold(trialCount, zFloor);

	const { assigned, overlapCount } = assignChronologicalEventSplits(
		observations,
		options.splitRatios ?? DEFAULT_SPLIT_RATIOS,
	);
	const devRows = assigned.filter((r) => r.split === "DEV");
	const valRows = assigned.filter((r) => r.split === "VAL");
	const holdoutRows = assigned.filter((r) => r.split === "HOLDOUT");

	const overall = summarizeSplit(assigned, clipEps, binCount);
	const dev = summarizeSplit(devRows, clipEps, binCount);
	const val = summarizeSplit(valRows, clipEps, binCount);
	const holdout = summarizeSplit(holdoutRows, clipEps, binCount);

	let verdict: FairValueCalibrationVerdict;
	if (
		overlapCount > 0 ||
		holdout.nEvents < minEvents ||
		holdout.brierDelta === null ||
		holdout.logLossDelta === null ||
		holdout.brierEventTStat === null ||
		holdout.logLossEventTStat === null
	) {
		verdict = "UNPROVEN";
	} else if (
		holdout.brierDelta > 0 &&
		holdout.logLossDelta > 0 &&
		holdout.brierEventTStat >= tBonf &&
		holdout.logLossEventTStat >= tBonf
	) {
		verdict = "MODEL_BEAT_MARKET";
	} else {
		verdict = "BASELINE_REJECTED";
	}

	return {
		modelId: options.modelId,
		modelSemver: options.modelSemver,
		testedScope: options.testedScope,
		notTested: options.notTested,
		trialCount,
		minEvents,
		tBonf,
		overlapCount,
		overall,
		splits: { DEV: dev, VAL: val, HOLDOUT: holdout },
		verdict,
		tradeEdgeNote:
			"Brier/log-loss beating market mid satisfies Layer 1 only; live capital requires positive net-of-fee, pessimistic-fill OOS trade P&L.",
	};
}

export interface NetOfFeeExecutionMetrics {
	readonly nTradedMarkets: number;
	readonly nTradedEvents: number;
	readonly meanGrossPnl: number | null;
	readonly meanFee: number | null;
	readonly meanNetPnl: number | null;
	readonly totalNetPnl: number;
	readonly netPnlEventTStat: number | null;
}

export interface NetOfFeeSplitMetrics {
	readonly taker: NetOfFeeExecutionMetrics;
	readonly makerMidReference: NetOfFeeExecutionMetrics;
}

export interface NetOfFeeCalibrationOptions {
	readonly minEdge?: number;
	readonly defaultFee?: VenueFeeDescriptor;
	readonly takerHalfSpread?: number;
	readonly splitRatios?: CalibrationSplitRatios;
}

export interface NetOfFeeCalibrationReport {
	readonly minEdge: number;
	readonly takerHalfSpread: number;
	readonly defaultFee: VenueFeeDescriptor;
	readonly overlapCount: number;
	readonly overall: NetOfFeeSplitMetrics;
	readonly splits: Readonly<Record<CalibrationSplitName, NetOfFeeSplitMetrics>>;
	readonly referenceNote: string;
}

const DEFAULT_FEE_DESCRIPTOR: VenueFeeDescriptor = Object.freeze({
	rate: 0.01,
	exponent: 1,
	takerOnly: true,
});

function summarizeNetOfFeeRows(
	rows: readonly CalibrationObservation[],
	executionMode: "maker" | "taker",
	minEdge: number,
	defaultFee: VenueFeeDescriptor,
	takerHalfSpread: number,
): NetOfFeeExecutionMetrics {
	let nTraded = 0;
	let sumGross = 0;
	let sumFee = 0;
	let sumNet = 0;
	const byEvent = new Map<string, { sumNet: number; count: number }>();

	for (const row of rows) {
		const edge = row.modelProb - row.marketProb;
		if (!Number.isFinite(edge) || Math.abs(edge) < minEdge) continue;
		const buyYes = edge > 0;
		const slip =
			executionMode === "taker"
				? Number.isFinite(row.halfSpreadPenalty) &&
					(row.halfSpreadPenalty as number) >= 0
					? (row.halfSpreadPenalty as number)
					: takerHalfSpread
				: 0;
		const rawEntry = buyYes ? row.marketProb + slip : 1 - row.marketProb + slip;
		const pEntry = Math.min(0.99, Math.max(0.01, rawEntry));
		const payout = buyYes ? row.outcome : 1 - row.outcome;
		const gross = payout - pEntry;
		const feeDesc = row.feeDescriptor ?? defaultFee;
		const fee = computePolymarketPerShareFee(pEntry, feeDesc, executionMode);
		const net = gross - fee;

		nTraded += 1;
		sumGross += gross;
		sumFee += fee;
		sumNet += net;
		const cur = byEvent.get(row.eventId) ?? { sumNet: 0, count: 0 };
		cur.sumNet += net;
		cur.count += 1;
		byEvent.set(row.eventId, cur);
	}

	if (nTraded === 0) {
		return {
			nTradedMarkets: 0,
			nTradedEvents: 0,
			meanGrossPnl: null,
			meanFee: null,
			meanNetPnl: null,
			totalNetPnl: 0,
			netPnlEventTStat: null,
		};
	}

	const eventMeans: number[] = [];
	for (const ev of byEvent.values()) {
		eventMeans.push(ev.sumNet / ev.count);
	}
	return {
		nTradedMarkets: nTraded,
		nTradedEvents: byEvent.size,
		meanGrossPnl: sumGross / nTraded,
		meanFee: sumFee / nTraded,
		meanNetPnl: sumNet / nTraded,
		totalNetPnl: sumNet,
		netPnlEventTStat: eventClusteredTStat(eventMeans),
	};
}

function summarizeNetSplit(
	rows: readonly CalibrationObservation[],
	minEdge: number,
	defaultFee: VenueFeeDescriptor,
	takerHalfSpread: number,
): NetOfFeeSplitMetrics {
	return {
		taker: summarizeNetOfFeeRows(
			rows,
			"taker",
			minEdge,
			defaultFee,
			takerHalfSpread,
		),
		makerMidReference: summarizeNetOfFeeRows(
			rows,
			"maker",
			minEdge,
			defaultFee,
			0,
		),
	};
}

/**
 * Evaluate pre-registered 1-share directional trade PnL across the same
 * chronological event-grouped `DEV`/`VAL`/`HOLDOUT` splits. `makerMidReference`
 * assumes mid fill with 0 fee / 0 rebate as an upper-bound reference only.
 */
export function evaluateNetOfFeeCalibration(
	observations: readonly CalibrationObservation[],
	options: NetOfFeeCalibrationOptions = {},
): NetOfFeeCalibrationReport {
	const rawEdge = Number.isFinite(options.minEdge)
		? (options.minEdge as number)
		: 0.02;
	const minEdge = Math.max(0, Math.min(0.49, rawEdge));
	const rawSlip = Number.isFinite(options.takerHalfSpread)
		? (options.takerHalfSpread as number)
		: 0.01;
	const takerHalfSpread = Math.max(0, Math.min(0.25, rawSlip));
	const defaultFee = options.defaultFee ?? DEFAULT_FEE_DESCRIPTOR;

	const { assigned, overlapCount } = assignChronologicalEventSplits(
		observations,
		options.splitRatios ?? DEFAULT_SPLIT_RATIOS,
	);
	const devRows = assigned.filter((r) => r.split === "DEV");
	const valRows = assigned.filter((r) => r.split === "VAL");
	const holdoutRows = assigned.filter((r) => r.split === "HOLDOUT");

	return {
		minEdge,
		takerHalfSpread,
		defaultFee,
		overlapCount,
		overall: summarizeNetSplit(assigned, minEdge, defaultFee, takerHalfSpread),
		splits: {
			DEV: summarizeNetSplit(devRows, minEdge, defaultFee, takerHalfSpread),
			VAL: summarizeNetSplit(valRows, minEdge, defaultFee, takerHalfSpread),
			HOLDOUT: summarizeNetSplit(
				holdoutRows,
				minEdge,
				defaultFee,
				takerHalfSpread,
			),
		},
		referenceNote:
			"taker charges exact Polymarket 5dp fd fee + half-spread slip; makerMidReference assumes mid fill with $0 fee and $0 rebate (upper-bound reference, not fill-rate proof).",
	};
}

export type BlendFitObjective = "log_loss" | "brier";

export interface PairedEnsembleObservation {
	readonly eventId: string;
	readonly marketId: string;
	readonly eventEndMs: number;
	readonly probA: number;
	readonly probB: number | null;
	readonly marketProb: number;
	readonly outcome: 0 | 1;
	readonly feeDescriptor?: VenueFeeDescriptor | null;
	readonly halfSpreadPenalty?: number;
}

export interface DevLogOddsBlendFitOptions {
	readonly objective?: BlendFitObjective;
	readonly minDevEvents?: number;
	readonly fitTemperature?: boolean;
	readonly clipEps?: number;
	readonly splitRatios?: CalibrationSplitRatios;
}

export interface DevLogOddsBlendFitResult {
	readonly weightA: number;
	readonly temperature: number;
	readonly objective: BlendFitObjective;
	readonly devEventsUsed: number;
	readonly devPairedObsUsed: number;
	readonly fallbackObsCount: number;
	readonly usedFallback: boolean;
	readonly overlapCount: number;
	readonly devLossModelA: number | null;
	readonly devLossModelB: number | null;
	readonly devLossBlended: number | null;
	readonly observations: readonly CalibrationObservation[];
}

export interface DevScalarGridCandidate<T> {
	readonly observation: T;
	readonly eventId: string;
	readonly eventEndMs: number;
	readonly hasSecondary: boolean;
	readonly outcome: 0 | 1;
}

export interface DevScalarWeightFitOptions {
	readonly objective?: BlendFitObjective;
	readonly minDevEvents?: number;
	readonly clipEps?: number;
	readonly splitRatios?: CalibrationSplitRatios;
}

export interface DevScalarWeightFitResult {
	readonly weightA: number;
	readonly objective: BlendFitObjective;
	readonly devEventsUsed: number;
	readonly devPairedObsUsed: number;
	readonly fallbackObsCount: number;
	readonly usedFallback: boolean;
	readonly overlapCount: number;
	readonly devLossWeight1: number | null;
	readonly devLossWeight0: number | null;
	readonly devLossBlended: number | null;
	readonly observations: readonly CalibrationObservation[];
}

function lossAt(
	prob: number,
	outcome: 0 | 1,
	objective: BlendFitObjective,
	clipEps: number,
): number {
	return objective === "brier"
		? computeBrierScore(prob, outcome)
		: computeLogLoss(prob, outcome, clipEps);
}

/**
 * Fit log-odds blend weight `weightA in [0, 1]` (and optional temperature) strictly
 * on chronological event-grouped `DEV` paired observations, then apply the frozen
 * parameters to `DEV`, `VAL`, and `HOLDOUT` with zero VAL/HOLDOUT look-ahead.
 */
export function fitDevLogOddsBlend(
	observations: readonly PairedEnsembleObservation[],
	options: DevLogOddsBlendFitOptions = {},
): DevLogOddsBlendFitResult {
	const objective: BlendFitObjective =
		options.objective === "brier" ? "brier" : "log_loss";
	const rawMinDev = Number.isFinite(options.minDevEvents)
		? (options.minDevEvents as number)
		: 20;
	const minDevEvents = Math.max(1, Math.floor(rawMinDev));
	const rawClip = Number.isFinite(options.clipEps)
		? (options.clipEps as number)
		: 1e-6;
	const clipEps = Math.min(0.49, Math.max(1e-6, rawClip));
	const fitTemp = options.fitTemperature === true;

	const splitSeeds: CalibrationObservation[] = observations.map((obs) => ({
		eventId: obs.eventId,
		marketId: obs.marketId,
		eventEndMs: obs.eventEndMs,
		modelProb: obs.probA,
		marketProb: obs.marketProb,
		outcome: obs.outcome,
	}));
	const { assigned, overlapCount } = assignChronologicalEventSplits(
		splitSeeds,
		options.splitRatios ?? DEFAULT_SPLIT_RATIOS,
	);

	const devPaired: PairedEnsembleObservation[] = [];
	const devEventsSet = new Set<string>();
	for (let i = 0; i < observations.length; i += 1) {
		const obs = observations[i] as PairedEnsembleObservation;
		const split = assigned[i]?.split;
		if (
			split === "DEV" &&
			obs.probB !== null &&
			Number.isFinite(obs.probB) &&
			Number.isFinite(obs.probA)
		) {
			devPaired.push(obs);
			devEventsSet.add(obs.eventId);
		}
	}

	const meanLoss = (w: number, temp: number): number => {
		if (devPaired.length === 0) return Number.POSITIVE_INFINITY;
		let sum = 0;
		for (const obs of devPaired) {
			const p = blendLogOddsProbs(
				obs.probA,
				obs.probB as number,
				w,
				temp,
				clipEps,
			);
			sum += lossAt(p, obs.outcome, objective, clipEps);
		}
		return sum / devPaired.length;
	};

	const devLossModelA =
		devPaired.length > 0
			? devPaired.reduce(
					(acc, obs) =>
						acc + lossAt(obs.probA, obs.outcome, objective, clipEps),
					0,
				) / devPaired.length
			: null;
	const devLossModelB =
		devPaired.length > 0
			? devPaired.reduce(
					(acc, obs) =>
						acc + lossAt(obs.probB as number, obs.outcome, objective, clipEps),
					0,
				) / devPaired.length
			: null;

	const devEventsUsed = devEventsSet.size;
	let weightA = 0.5;
	let temperature = 1;
	let usedFallback = false;

	if (devEventsUsed < minDevEvents) {
		usedFallback = true;
	} else {
		let bestW = 0.5;
		let bestLoss = meanLoss(bestW, 1);
		for (let i = 0; i <= 20; i += 1) {
			const w = i / 20;
			const l = meanLoss(w, 1);
			if (l < bestLoss - 1e-12) {
				bestLoss = l;
				bestW = w;
			}
		}
		const lo = Math.round(Math.max(0, bestW - 0.05) * 100);
		const hi = Math.round(Math.min(1, bestW + 0.05) * 100);
		for (let k = lo; k <= hi; k += 1) {
			const w = k / 100;
			const l = meanLoss(w, 1);
			if (l < bestLoss - 1e-12) {
				bestLoss = l;
				bestW = w;
			}
		}
		let bestTemp = 1;
		if (fitTemp) {
			for (let pass = 0; pass < 2; pass += 1) {
				for (let t = 70; t <= 130; t += 2) {
					const temp = t / 100;
					const l = meanLoss(bestW, temp);
					if (l < bestLoss - 1e-12) {
						bestLoss = l;
						bestTemp = temp;
					}
				}
				for (let k = 0; k <= 100; k += 1) {
					const w = k / 100;
					const l = meanLoss(w, bestTemp);
					if (l < bestLoss - 1e-12) {
						bestLoss = l;
						bestW = w;
					}
				}
			}
		}
		weightA = Math.round(bestW * 100) / 100;
		temperature = Math.round(bestTemp * 100) / 100;
	}

	const devLossBlended =
		devPaired.length > 0 ? meanLoss(weightA, temperature) : null;

	let fallbackObsCount = 0;
	const blended: CalibrationObservation[] = observations.map((obs) => {
		let modelProb: number;
		if (
			obs.probB !== null &&
			Number.isFinite(obs.probB) &&
			Number.isFinite(obs.probA)
		) {
			modelProb = blendLogOddsProbs(
				obs.probA,
				obs.probB,
				weightA,
				temperature,
				clipEps,
			);
		} else {
			fallbackObsCount += 1;
			modelProb = clampProb(obs.probA);
		}
		return {
			eventId: obs.eventId,
			marketId: obs.marketId,
			eventEndMs: obs.eventEndMs,
			modelProb,
			marketProb: obs.marketProb,
			outcome: obs.outcome,
			...(obs.feeDescriptor !== undefined
				? { feeDescriptor: obs.feeDescriptor }
				: {}),
			...(obs.halfSpreadPenalty !== undefined
				? { halfSpreadPenalty: obs.halfSpreadPenalty }
				: {}),
		};
	});

	return {
		weightA,
		temperature,
		objective,
		devEventsUsed,
		devPairedObsUsed: devPaired.length,
		fallbackObsCount,
		usedFallback,
		overlapCount,
		devLossModelA,
		devLossModelB,
		devLossBlended,
		observations: blended,
	};
}

/**
 * Fit a scalar blend weight `weightA in [0, 1]` strictly on chronological
 * event-grouped `DEV` paired candidates via coarse-to-fine grid search, then
 * apply the frozen weight to all candidates across `DEV`, `VAL`, and `HOLDOUT`.
 */
export function fitDevScalarWeightBlend<T>(
	candidates: readonly DevScalarGridCandidate<T>[],
	evaluateAtWeight: (
		observation: T,
		weightA: number,
	) => CalibrationObservation | null,
	options: DevScalarWeightFitOptions = {},
): DevScalarWeightFitResult {
	const objective: BlendFitObjective =
		options.objective === "brier" ? "brier" : "log_loss";
	const rawMinDev = Number.isFinite(options.minDevEvents)
		? (options.minDevEvents as number)
		: 20;
	const minDevEvents = Math.max(1, Math.floor(rawMinDev));
	const rawClip = Number.isFinite(options.clipEps)
		? (options.clipEps as number)
		: 1e-6;
	const clipEps = Math.min(0.49, Math.max(1e-6, rawClip));

	const splitSeeds: CalibrationObservation[] = candidates.map((cand, idx) => ({
		eventId: cand.eventId,
		marketId: `seed-${idx}`,
		eventEndMs: cand.eventEndMs,
		modelProb: 0.5,
		marketProb: 0.5,
		outcome: cand.outcome,
	}));
	const { assigned, overlapCount } = assignChronologicalEventSplits(
		splitSeeds,
		options.splitRatios ?? DEFAULT_SPLIT_RATIOS,
	);

	const devPaired: DevScalarGridCandidate<T>[] = [];
	const devEventsSet = new Set<string>();
	for (let i = 0; i < candidates.length; i += 1) {
		const cand = candidates[i] as DevScalarGridCandidate<T>;
		if (assigned[i]?.split === "DEV" && cand.hasSecondary) {
			const probe = evaluateAtWeight(cand.observation, 0.5);
			if (probe !== null && Number.isFinite(probe.modelProb)) {
				devPaired.push(cand);
				devEventsSet.add(cand.eventId);
			}
		}
	}

	const meanLossAt = (w: number): number | null => {
		if (devPaired.length === 0) return null;
		let sum = 0;
		let count = 0;
		for (const cand of devPaired) {
			const res = evaluateAtWeight(cand.observation, w);
			if (!res || !Number.isFinite(res.modelProb)) continue;
			sum += lossAt(res.modelProb, cand.outcome, objective, clipEps);
			count += 1;
		}
		return count > 0 ? sum / count : null;
	};

	const devLossWeight1 = meanLossAt(1);
	const devLossWeight0 = meanLossAt(0);
	const devEventsUsed = devEventsSet.size;

	let weightA = 0.5;
	let usedFallback = false;
	if (devEventsUsed < minDevEvents) {
		usedFallback = true;
	} else {
		let bestW = 0.5;
		let bestLoss = meanLossAt(bestW) ?? Number.POSITIVE_INFINITY;
		for (let i = 0; i <= 20; i += 1) {
			const w = i / 20;
			const l = meanLossAt(w);
			if (l !== null && l < bestLoss - 1e-12) {
				bestLoss = l;
				bestW = w;
			}
		}
		const lo = Math.round(Math.max(0, bestW - 0.05) * 100);
		const hi = Math.round(Math.min(1, bestW + 0.05) * 100);
		for (let k = lo; k <= hi; k += 1) {
			const w = k / 100;
			const l = meanLossAt(w);
			if (l !== null && l < bestLoss - 1e-12) {
				bestLoss = l;
				bestW = w;
			}
		}
		weightA = Math.round(bestW * 100) / 100;
	}

	const devLossBlended = meanLossAt(weightA);
	let fallbackObsCount = 0;
	const observations: CalibrationObservation[] = [];
	for (const cand of candidates) {
		if (cand.hasSecondary) {
			const res = evaluateAtWeight(cand.observation, weightA);
			if (res && Number.isFinite(res.modelProb)) {
				observations.push(res);
				continue;
			}
		}
		fallbackObsCount += 1;
		const fallbackRes = evaluateAtWeight(cand.observation, 1);
		if (fallbackRes && Number.isFinite(fallbackRes.modelProb)) {
			observations.push(fallbackRes);
		}
	}

	return {
		weightA,
		objective,
		devEventsUsed,
		devPairedObsUsed: devPaired.length,
		fallbackObsCount,
		usedFallback,
		overlapCount,
		devLossWeight1,
		devLossWeight0,
		devLossBlended,
		observations,
	};
}
