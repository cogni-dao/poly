// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/trade-through-sim.ts
 * Purpose: Pure chronological trade-through passive NO fill simulator, 5-term markout decomposition, Kalshi exact fee math, and call-clustered statistical proof helpers.
 * Scope: Zero I/O, zero clocks, zero env reads. Consumes exact pure planner, selector, guard, and fair-value modules (live == replay parity).
 * Invariants:
 *   - NO_WON_MID — resting BUY NO orders NEVER fill off won-mid; strict mode requires trade.noPrice < limitPrice strictly after activation latency.
 *   - TELESCOPING_MARKOUT — halfSpread + incentives - instantTox - macroDrift - feesSlip equals realizedNetPnlPerShare within 1e-9.
 *   - CALL_CLUSTERED_STATS — sibling words in one earnings call cluster into a single independent event observation.
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/quant-proof-checklist, https://poly.cognidao.org/knowledge/polymarket-edge-canon
 * @internal
 */

import {
	type EarningsGuardHaltReason,
	type EarningsGuardLimits,
	evaluateEarningsAssignmentGuard,
	evaluateSequentialEProcess,
	resolveTopicCapBucket,
	type SequentialEProcessStatus,
	type TopicCapMode,
} from "./assignment-guard";
import type { CallClockSource, TopicFactor } from "./calendar";
import { evaluateEarningsAlgorithm } from "./contract";
import {
	buildPeerMentionBaseRate,
	buildPeerMentionBaseRateIndexed,
	computeMentionFairValue,
	createSettledMentionIndex,
	type LogitShrinkageCalibrationObservation,
	type SettledMentionIndex,
	type SettledMentionObservation,
} from "./fair-value";
import {
	PASSIVE_NO_MENTION_DEFINITION,
	type PassiveNoMentionConfig,
	planPassiveNoMention,
} from "./planner";

export interface HistoricalTradePrint {
	readonly tradeId: string;
	readonly tsMs: number;
	readonly yesPrice: number;
	readonly noPrice: number;
	readonly count: number;
	readonly takerSide: "yes" | "no";
}

export interface HistoricalCandlePoint {
	readonly endTsMs: number;
	readonly yesBidClose: number | null;
	readonly yesAskClose: number | null;
	readonly tradeClose: number | null;
	readonly volume: number;
}

export interface HistoricalMentionMarketTape {
	readonly ticker: string;
	readonly eventTicker: string;
	readonly symbol: string;
	readonly word: string;
	readonly normalizedWord: string;
	readonly topicFactor: TopicFactor;
	readonly marketType: string | null;
	readonly eventTitle: string;
	readonly rulesPrimary: string;
	readonly feeType: string | null;
	readonly feeMultiplier: number | null;
	readonly callStartMs: number;
	readonly edgarReleaseMs: number | null;
	readonly settledAtMs: number;
	readonly clockSource: CallClockSource;
	readonly resultYes: boolean;
	readonly trades: readonly HistoricalTradePrint[];
	readonly candles: readonly HistoricalCandlePoint[];
}

export type SimFillMode = "strict_trade_through" | "touch_queue";

export interface SimExecutionOptions {
	readonly fillMode: SimFillMode;
	readonly queueAheadShares: number;
	readonly placeLatencyMs: number;
	readonly cancelLatencyMs: number;
	readonly edgarShieldEnabled: boolean;
	readonly peerWindowDays: number;
	readonly feeRounding: "centicent" | "whole_cent";
	readonly flattenMode: "hold_to_settlement" | "taker_t12h" | "passive_t12h";
	readonly flattenHoursBeforeCall: number;
	readonly implementationRevision: string;
	readonly assignmentId: string;
	readonly fastPlanMode?: boolean;
}

export interface SimulatedFillRecord {
	readonly ticker: string;
	readonly eventTicker: string;
	readonly topicFactor: TopicFactor;
	readonly side: "BUY" | "SELL";
	readonly fillTsMs: number;
	readonly fillPriceNo: number;
	readonly shares: number;
	readonly notionalUsd: number;
	readonly feeUsd: number;
	readonly midNoAtFill: number;
	readonly midNoAt60s: number;
	readonly midNoAt5m: number;
	readonly midNoAt60m: number;
	readonly resultNo: number;
	readonly halfSpreadPerSh: number;
	readonly incentivesPerSh: number;
	readonly instantTox60sPerSh: number;
	readonly macroDrift60sPerSh: number;
	readonly feesPerSh: number;
	readonly netPnlPerSh: number;
	readonly netPnlUsd: number;
	readonly markoutTelescopeErr: number;
	readonly fillKind: "trade_through" | "touch_queue" | "taker_flatten";
}

export type PriceBandLabel =
	| "1c-10c"
	| "11c-20c"
	| "21c-50c"
	| "51c-85c"
	| "86c-99c";

export interface PriceBandBucketSummary {
	readonly band: PriceBandLabel;
	readonly markets: number;
	readonly filledMarkets: number;
	readonly totalShares: number;
	readonly boughtUsd: number;
	readonly netPnlUsd: number;
	readonly roiPct: number;
}

export interface MarketSimulationOutcome {
	readonly ticker: string;
	readonly eventTicker: string;
	readonly topicFactor: TopicFactor;
	readonly topicCapBucket: string;
	readonly clockSource: CallClockSource;
	readonly resultYes: boolean;
	readonly hadEdgarShield: boolean;
	readonly hadGuardHalt: boolean;
	readonly guardHaltReason: EarningsGuardHaltReason;
	readonly hadLongshotGate: boolean;
	readonly ordersPlaced: number;
	readonly ordersCanceledByShield: number;
	readonly ordersCanceledByPreCall: number;
	readonly filledBuyShares: number;
	readonly filledSellShares: number;
	readonly notionalBoughtUsd: number;
	readonly totalFeesUsd: number;
	readonly realizedNetPnlUsd: number;
	readonly netReturnOnCapital: number | null;
	readonly fills: readonly SimulatedFillRecord[];
	readonly lastDecisionReason: string;
	readonly brierMarket: number | null;
	readonly brierPeer: number | null;
	readonly logLossMarket: number | null;
	readonly logLossPeer: number | null;
	readonly decisionYesMid: number | null;
	readonly decisionPeerYes: number | null;
	readonly decisionPHatYes: number | null;
	readonly decisionPeerSampleCount: number;
	readonly decisionEntryNoBid: number | null;
}

export interface CallClusterStats {
	readonly calls: number;
	readonly mean: number;
	readonly se: number;
	readonly tStat: number;
	readonly exBest2Mean: number;
	readonly exWorst2Mean: number;
	readonly positiveShare: number;
}

export interface BacktestSummaryStats {
	readonly totalMarkets: number;
	readonly eligibleCalls: number;
	readonly filledMarkets: number;
	readonly filledCalls: number;
	readonly fillRateMarkets: number;
	readonly totalOrdersPlaced: number;
	readonly totalShieldCancels: number;
	readonly totalBoughtUsd: number;
	readonly totalFeesUsd: number;
	readonly totalNetPnlUsd: number;
	readonly roiPct: number;
	readonly callPnlUsd: CallClusterStats;
	readonly callReturn: CallClusterStats;
	readonly avgHalfSpreadCents: number;
	readonly avgIncentivesCents: number;
	readonly avgInstantTox60sCents: number;
	readonly avgMacroDrift60sCents: number;
	readonly avgFeesCents: number;
	readonly avgNetPerShCents: number;
	readonly avgMarkout60sCents: number;
	readonly avgMarkout5mCents: number;
	readonly avgMarkout60mCents: number;
	readonly maxTelescopeErr: number;
	readonly brierDelta: CallClusterStats | null;
	readonly logLossDelta: CallClusterStats | null;
	readonly brierDeltaVsLinear25: CallClusterStats | null;
	readonly logLossDeltaVsLinear25: CallClusterStats | null;
	readonly brierLinear25VsMarket: CallClusterStats | null;
	readonly logLossLinear25VsMarket: CallClusterStats | null;
	readonly guardHaltedMarkets: number;
	readonly topicCapHaltedMarkets: number;
	readonly longshotGatedMarkets: number;
	readonly priceBandBreakdown: readonly PriceBandBucketSummary[];
	readonly eProcess: SequentialEProcessStatus | null;
}

/** Kalshi quadratic taker fee: mult=1, rate=0.07. Direct accounts round up to $0.0001 centicent. */
export function computeKalshiTakerFee(
	shares: number,
	price: number,
	rounding: "centicent" | "whole_cent" = "centicent",
): number {
	if (
		!Number.isFinite(shares) ||
		shares <= 0 ||
		!Number.isFinite(price) ||
		price <= 0 ||
		price >= 1
	) {
		return 0;
	}
	const raw = 0.07 * shares * price * (1 - price);
	if (rounding === "whole_cent") {
		return Math.ceil(raw * 100 - 1e-9) / 100;
	}
	return Math.ceil(raw * 10_000 - 1e-9) / 10_000;
}

function clamp01(p: number): number {
	return Math.max(1e-6, Math.min(1 - 1e-6, p));
}

function brier(pYes: number, yYes: number): number {
	const d = pYes - yYes;
	return d * d;
}

function logLoss(pYes: number, yYes: number): number {
	const p = clamp01(pYes);
	return -(yYes * Math.log(p) + (1 - yYes) * Math.log(1 - p));
}

/** Standard normal inverse CDF (Acklam rational approximation) for Bonferroni thresholds. */
export function normInvCdf(p: number): number {
	if (p <= 0) return Number.NEGATIVE_INFINITY;
	if (p >= 1) return Number.POSITIVE_INFINITY;
	const a0 = -39.69683028665376;
	const a1 = 220.9460984245205;
	const a2 = -275.9285104469687;
	const a3 = 138.357751867269;
	const a4 = -30.66479806614716;
	const a5 = 2.506628277459239;
	const b0 = -54.47609879822406;
	const b1 = 161.5858368580409;
	const b2 = -155.6989798598866;
	const b3 = 66.80131188771972;
	const b4 = -13.28068155288572;
	const c0 = -0.007784894002430293;
	const c1 = -0.3223964580411365;
	const c2 = -2.400758277161838;
	const c3 = -2.549732539343734;
	const c4 = 4.374664141464968;
	const c5 = 2.938163982698783;
	const d0 = 0.007784695709041462;
	const d1 = 0.3224671290700398;
	const d2 = 2.445134137142996;
	const d3 = 3.754408661907416;
	const pLow = 0.02425;
	const pHigh = 1 - pLow;
	if (p < pLow) {
		const q = Math.sqrt(-2 * Math.log(p));
		return (
			(((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
			((((d0 * q + d1) * q + d2) * q + d3) * q + 1)
		);
	}
	if (p <= pHigh) {
		const q = p - 0.5;
		const r = q * q;
		return (
			((((((a0 * r + a1) * r + a2) * r + a3) * r + a4) * r + a5) * q) /
			(((((b0 * r + b1) * r + b2) * r + b3) * r + b4) * r + 1)
		);
	}
	const q = Math.sqrt(-2 * Math.log(1 - p));
	return -(
		(((((c0 * q + c1) * q + c2) * q + c3) * q + c4) * q + c5) /
		((((d0 * q + d1) * q + d2) * q + d3) * q + 1)
	);
}

/** Standard normal CDF (Abramowitz-Stegun approximation). */
export function normCdf(x: number): number {
	const t = 1 / (1 + 0.2316419 * Math.abs(x));
	const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
	const poly =
		t *
		(0.31938153 +
			t *
				(-0.356563782 +
					t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
	return x >= 0 ? 1 - d * poly : d * poly;
}

export function bonferroniThreshold(trialCount: number, alpha = 0.05): number {
	const n = Math.max(1, Math.floor(trialCount));
	return normInvCdf(1 - alpha / n);
}

/** Deflated Sharpe Ratio (Bailey & Lopez de Prado 2014) for non-annualized per-call returns. */
export function computeDeflatedSharpeRatio(
	returns: readonly number[],
	trialCount: number,
): number | null {
	const vals = returns.filter((v) => Number.isFinite(v));
	const n = vals.length;
	if (n < 5) return null;
	const mean = vals.reduce((a, b) => a + b, 0) / n;
	const variance =
		vals.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1);
	const sd = Math.sqrt(variance);
	if (sd <= 1e-12) return null;
	const sr = mean / sd;
	const m3 = vals.reduce((a, b) => a + ((b - mean) / sd) ** 3, 0) / n;
	const m4 = vals.reduce((a, b) => a + ((b - mean) / sd) ** 4, 0) / n;
	const trials = Math.max(1, Math.floor(trialCount));
	const euler = 0.5772156649;
	const srStar =
		trials > 1
			? ((1 - euler) * normInvCdf(1 - 1 / trials) +
					euler * normInvCdf(1 - 1 / (trials * Math.E))) /
				Math.sqrt(n - 1)
			: 0;
	const denom = Math.sqrt(
		Math.max(1e-12, 1 - m3 * sr + ((m4 - 1) / 4) * sr * sr),
	);
	const z = ((sr - srStar) * Math.sqrt(n - 1)) / denom;
	return normCdf(z);
}

export function computeClusterStats(
	values: readonly number[],
): CallClusterStats {
	const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	const n = clean.length;
	if (n === 0) {
		return {
			calls: 0,
			mean: 0,
			se: 0,
			tStat: 0,
			exBest2Mean: 0,
			exWorst2Mean: 0,
			positiveShare: 0,
		};
	}
	const mean = clean.reduce((a, b) => a + b, 0) / n;
	const variance =
		n > 1
			? clean.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1)
			: 0;
	const se = n > 1 ? Math.sqrt(variance / n) : 0;
	const tStat = se > 1e-12 ? mean / se : 0;
	const exBest2 = n > 2 ? clean.slice(0, n - 2) : clean;
	const exWorst2 = n > 2 ? clean.slice(2) : clean;
	const exBest2Mean = exBest2.reduce((a, b) => a + b, 0) / exBest2.length;
	const exWorst2Mean = exWorst2.reduce((a, b) => a + b, 0) / exWorst2.length;
	const positiveShare = clean.filter((v) => v > 0).length / n;
	return {
		calls: n,
		mean,
		se,
		tStat,
		exBest2Mean,
		exWorst2Mean,
		positiveShare,
	};
}

interface RestingOrderState {
	readonly orderId: string;
	readonly side: "BUY" | "SELL";
	readonly limitPrice: number;
	remainingShares: number;
	readonly placedAtMs: number;
	activeAtMs: number;
	cancelAtMs: number | null;
	queueAheadShares: number;
}

function upperBoundCandles(
	candles: readonly HistoricalCandlePoint[],
	nowMs: number,
): number {
	let lo = 0;
	let hi = candles.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((candles[mid]?.endTsMs ?? Number.POSITIVE_INFINITY) <= nowMs) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo - 1;
}

function upperBoundTrades(
	trades: readonly HistoricalTradePrint[],
	nowMs: number,
): number {
	let lo = 0;
	let hi = trades.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((trades[mid]?.tsMs ?? Number.POSITIVE_INFINITY) <= nowMs) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo - 1;
}

function lowerBoundTrades(
	trades: readonly HistoricalTradePrint[],
	targetMs: number,
): number {
	let lo = 0;
	let hi = trades.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if ((trades[mid]?.tsMs ?? Number.POSITIVE_INFINITY) < targetMs) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	return lo;
}

function deriveBookAt(
	trades: readonly HistoricalTradePrint[],
	candles: readonly HistoricalCandlePoint[],
	nowMs: number,
	maxBookAgeMs: number,
): {
	bestNoBid: number;
	bestNoAsk: number;
	yesMid: number;
	bestYesBidSize: number;
	bestNoBidSize: number;
	visibleNoBidDepthShares: number;
	observedAtMs: number;
} | null {
	// Prefer latest candlestick quote snapshot if fresh, falling back to recent trade print spread.
	let latestCandle: HistoricalCandlePoint | null = null;
	for (let i = upperBoundCandles(candles, nowMs); i >= 0; i--) {
		const c = candles[i];
		if (!c) continue;
		if (c.yesBidClose !== null && c.yesAskClose !== null) {
			latestCandle = c;
			break;
		}
	}
	const trIdx = upperBoundTrades(trades, nowMs);
	const latestTrade: HistoricalTradePrint | null =
		trIdx >= 0 ? (trades[trIdx] ?? null) : null;
	const candleFresh =
		latestCandle !== null &&
		latestCandle.yesBidClose !== null &&
		latestCandle.yesAskClose !== null &&
		nowMs - latestCandle.endTsMs <= Math.max(maxBookAgeMs, 3_600_000);
	const tradeFresh =
		latestTrade !== null &&
		nowMs - latestTrade.tsMs <= Math.max(maxBookAgeMs, 6 * 3_600_000);

	// Prefer strictly newer trade update (carrying candle half-spread) so books stay fresh between hourly candles.
	if (
		candleFresh &&
		latestCandle !== null &&
		latestCandle.yesBidClose !== null &&
		latestCandle.yesAskClose !== null
	) {
		const yesBid = Math.max(0.01, Math.min(0.98, latestCandle.yesBidClose));
		const yesAsk = Math.max(
			yesBid + 0.01,
			Math.min(0.99, latestCandle.yesAskClose),
		);
		const candleHalfSpread = Math.max(
			0.01,
			Math.min(0.08, (yesAsk - yesBid) / 2),
		);
		if (
			tradeFresh &&
			latestTrade !== null &&
			latestTrade.tsMs > latestCandle.endTsMs
		) {
			const pNo = latestTrade.noPrice;
			const bestNoBid = Math.max(
				0.01,
				Math.min(0.97, Math.floor((pNo - candleHalfSpread) * 100) / 100),
			);
			const bestNoAsk = Math.max(
				bestNoBid + 0.01,
				Math.min(0.99, Math.ceil((pNo + candleHalfSpread) * 100) / 100),
			);
			const depth = Math.max(
				25,
				Math.min(500, latestCandle.volume || latestTrade.count || 50),
			);
			return {
				bestNoBid,
				bestNoAsk,
				yesMid: 1 - (bestNoBid + bestNoAsk) / 2,
				bestYesBidSize: depth,
				bestNoBidSize: depth,
				visibleNoBidDepthShares: depth,
				observedAtMs: latestTrade.tsMs,
			};
		}
		const bestNoBid = Number((1 - yesAsk).toFixed(4));
		const bestNoAsk = Number((1 - yesBid).toFixed(4));
		if (bestNoBid > 0 && bestNoBid < bestNoAsk && bestNoAsk < 1) {
			const estDepth = Math.max(25, Math.min(500, latestCandle.volume || 50));
			return {
				bestNoBid,
				bestNoAsk,
				yesMid: (yesBid + yesAsk) / 2,
				bestYesBidSize: estDepth,
				bestNoBidSize: estDepth,
				visibleNoBidDepthShares: estDepth,
				observedAtMs: latestCandle.endTsMs,
			};
		}
	}

	if (!tradeFresh || !latestTrade) return null;
	// Construct conservative top-of-book around last print without look-ahead.
	const pNo = latestTrade.noPrice;
	const halfSpr = 0.02;
	const bestNoBid = Math.max(
		0.01,
		Math.min(0.97, Math.floor((pNo - halfSpr) * 100) / 100),
	);
	const bestNoAsk = Math.max(
		bestNoBid + 0.01,
		Math.min(0.99, Math.ceil((pNo + halfSpr) * 100) / 100),
	);
	const depth = Math.max(25, latestTrade.count);
	return {
		bestNoBid,
		bestNoAsk,
		yesMid: 1 - (bestNoBid + bestNoAsk) / 2,
		bestYesBidSize: depth,
		bestNoBidSize: depth,
		visibleNoBidDepthShares: depth,
		observedAtMs: latestTrade.tsMs,
	};
}

function lookupNoMidAt(
	tape: HistoricalMentionMarketTape,
	targetMs: number,
	fallbackMid: number,
): number {
	// First trade at or after targetMs, else latest candle at or before targetMs, else fallback.
	const trIdx = lowerBoundTrades(tape.trades, targetMs);
	const tr = tape.trades[trIdx];
	if (tr) {
		return tr.noPrice;
	}
	for (let i = upperBoundCandles(tape.candles, targetMs); i >= 0; i--) {
		const c = tape.candles[i];
		if (c) {
			if (c.yesBidClose !== null && c.yesAskClose !== null) {
				return 1 - (c.yesBidClose + c.yesAskClose) / 2;
			}
			if (c.tradeClose !== null) {
				return 1 - c.tradeClose;
			}
		}
	}
	return fallbackMid;
}

/**
 * Simulate one historical settled market chronologically using the pure
 * planner, PIT peer estimator, assignment guard, and trade-through fill physics.
 */
export function simulateHistoricalMentionMarket(args: {
	readonly tape: HistoricalMentionMarketTape;
	readonly settledHistory: readonly SettledMentionObservation[];
	readonly settledIndex?: SettledMentionIndex;
	readonly config: PassiveNoMentionConfig;
	readonly guardLimits: EarningsGuardLimits;
	readonly options: SimExecutionOptions;
	readonly topicCapBucket?: string;
	readonly priorExposure?: {
		readonly callUsd: number;
		readonly topicUsd: number;
		readonly portfolioUsd: number;
		readonly drawdownUsd: number;
		readonly settledCallReturns: readonly number[];
	};
}): MarketSimulationOutcome {
	const { tape, settledHistory, settledIndex, config, guardLimits, options } =
		args;
	const resolvedTopicCapBucket =
		args.topicCapBucket ??
		resolveTopicCapBucket({
			topicFactor: tape.topicFactor,
			word: tape.word,
			eventTicker: tape.eventTicker,
			ticker: tape.ticker,
		});
	const trades = [...tape.trades].sort((a, b) => a.tsMs - b.tsMs);
	const candles = [...tape.candles].sort((a, b) => a.endTsMs - b.endTsMs);
	const yNo = tape.resultYes ? 0 : 1;
	const yYes = tape.resultYes ? 1 : 0;

	const entryStartMs =
		tape.callStartMs - config.entryWindowMaxHours * 3_600_000;
	const cutoffEndMs =
		options.edgarShieldEnabled && tape.edgarReleaseMs !== null
			? Math.min(tape.callStartMs, tape.edgarReleaseMs + 10 * 60_000)
			: tape.callStartMs;

	// Build chronological decision timestamps: candle closes + trade prints inside window + 8-K + T-12h + pre-call shield.
	const decisionSet = new Set<number>();
	for (const c of candles) {
		if (c.endTsMs >= entryStartMs && c.endTsMs <= cutoffEndMs) {
			decisionSet.add(c.endTsMs);
		}
	}
	for (const tr of trades) {
		if (tr.tsMs >= entryStartMs && tr.tsMs <= cutoffEndMs) {
			decisionSet.add(tr.tsMs);
		}
	}
	if (options.edgarShieldEnabled && tape.edgarReleaseMs !== null) {
		decisionSet.add(tape.edgarReleaseMs);
	}
	if (options.flattenMode !== "hold_to_settlement") {
		const flattenTs =
			tape.callStartMs - options.flattenHoursBeforeCall * 3_600_000;
		if (flattenTs >= entryStartMs && flattenTs <= cutoffEndMs) {
			decisionSet.add(flattenTs);
		}
	}
	const preCallTs = tape.callStartMs - config.preCallCancelHours * 3_600_000;
	if (preCallTs >= entryStartMs && preCallTs <= cutoffEndMs) {
		decisionSet.add(preCallTs);
	}
	const timeline = [...decisionSet].sort((a, b) => a - b);

	const effectiveConfig: PassiveNoMentionConfig =
		options.flattenMode === "passive_t12h"
			? {
					...config,
					exitMode: "flatten_pre_call",
					flattenBeforeCallHours: options.flattenHoursBeforeCall,
				}
			: { ...config, exitMode: "hold_to_settlement" };
	const parsedFastConfig = options.fastPlanMode
		? PASSIVE_NO_MENTION_DEFINITION.parseConfig(effectiveConfig)
		: null;

	let restingOrders: RestingOrderState[] = [];
	let orderSeq = 0;
	let heldNoShares = 0;
	let costBoughtUsd = 0;
	let proceedsSoldUsd = 0;
	let totalFeesUsd = 0;
	let ordersPlaced = 0;
	let ordersCanceledByShield = 0;
	let ordersCanceledByPreCall = 0;
	let lastDecisionReason = "no_events_in_window";
	let hadGuardHalt = false;
	let guardHaltReason: EarningsGuardHaltReason = "none";
	let hadLongshotGate = false;
	let decisionYesMid: number | null = null;
	let decisionPeerYes: number | null = null;
	let decisionPHatYes: number | null = null;
	let decisionPeerSampleCount = 0;
	let decisionEntryNoBid: number | null = null;
	let takerFlattened = false;
	const fills: SimulatedFillRecord[] = [];

	// Index trades pointer for O(T) chronological matching across decision ticks.
	let tradePtr = 0;
	let prevDecisionMs = Number.NEGATIVE_INFINITY;
	const prior = args.priorExposure ?? {
		callUsd: 0,
		topicUsd: 0,
		portfolioUsd: 0,
		drawdownUsd: 0,
		settledCallReturns: [],
	};

	const fillOrder = (
		order: RestingOrderState,
		fillTsMs: number,
		fillShares: number,
		fillPriceNo: number,
		feeUsd: number,
		fillKind: SimulatedFillRecord["fillKind"],
	) => {
		const midAtFill = lookupNoMidAt(tape, fillTsMs, fillPriceNo);
		const mid60s = lookupNoMidAt(tape, fillTsMs + 60_000, midAtFill);
		const mid5m = lookupNoMidAt(tape, fillTsMs + 300_000, mid60s);
		const mid60m = lookupNoMidAt(tape, fillTsMs + 3_600_000, mid5m);
		const s = order.side === "BUY" ? 1 : -1;
		const halfSpreadPerSh = s * (midAtFill - fillPriceNo);
		const incentivesPerSh = 0;
		const instantTox60sPerSh = -s * (midAtFill - mid60s);
		const macroDrift60sPerSh = -s * (mid60s - yNo);
		const feesPerSh = feeUsd / fillShares;
		const netPnlPerSh = s * (yNo - fillPriceNo) - feesPerSh;
		const reconstructed =
			halfSpreadPerSh +
			incentivesPerSh +
			instantTox60sPerSh +
			macroDrift60sPerSh -
			feesPerSh;
		const markoutTelescopeErr = Math.abs(reconstructed - netPnlPerSh);
		const notionalUsd = fillShares * fillPriceNo;
		const netPnlUsd = netPnlPerSh * fillShares;

		if (order.side === "BUY") {
			heldNoShares += fillShares;
			costBoughtUsd += notionalUsd;
		} else {
			heldNoShares = Math.max(0, heldNoShares - fillShares);
			proceedsSoldUsd += notionalUsd;
		}
		totalFeesUsd += feeUsd;
		order.remainingShares = Math.max(0, order.remainingShares - fillShares);

		fills.push({
			ticker: tape.ticker,
			eventTicker: tape.eventTicker,
			topicFactor: tape.topicFactor,
			side: order.side,
			fillTsMs,
			fillPriceNo,
			shares: fillShares,
			notionalUsd,
			feeUsd,
			midNoAtFill: midAtFill,
			midNoAt60s: mid60s,
			midNoAt5m: mid5m,
			midNoAt60m: mid60m,
			resultNo: yNo,
			halfSpreadPerSh,
			incentivesPerSh,
			instantTox60sPerSh,
			macroDrift60sPerSh,
			feesPerSh,
			netPnlPerSh,
			netPnlUsd,
			markoutTelescopeErr,
			fillKind,
		});
	};

	const pruneExpiredOrders = (atMs: number) => {
		restingOrders = restingOrders.filter(
			(o) =>
				o.remainingShares >= 1e-6 &&
				(o.cancelAtMs === null || atMs < o.cancelAtMs),
		);
	};

	const processTradesUpTo = (upToMs: number) => {
		while (tradePtr < trades.length) {
			const tr = trades[tradePtr];
			if (!tr || tr.tsMs > upToMs) break;
			tradePtr += 1;

			// Prune orders whose cancel latency has elapsed prior to this print.
			pruneExpiredOrders(tr.tsMs);

			for (const o of restingOrders) {
				if (tr.tsMs < o.activeAtMs || o.remainingShares <= 1e-6) continue;
				if (o.side === "BUY") {
					if (tr.noPrice < o.limitPrice - 1e-9) {
						const qty = Math.min(o.remainingShares, tr.count);
						if (qty > 0) {
							fillOrder(o, tr.tsMs, qty, o.limitPrice, 0, "trade_through");
						}
					} else if (
						options.fillMode === "touch_queue" &&
						Math.abs(tr.noPrice - o.limitPrice) <= 1e-9 &&
						tr.takerSide === "yes"
					) {
						if (o.queueAheadShares > 0) {
							const consumed = Math.min(o.queueAheadShares, tr.count);
							o.queueAheadShares -= consumed;
							const leftover = tr.count - consumed;
							if (leftover > 0) {
								const qty = Math.min(o.remainingShares, leftover);
								fillOrder(o, tr.tsMs, qty, o.limitPrice, 0, "touch_queue");
							}
						} else {
							const qty = Math.min(o.remainingShares, tr.count);
							fillOrder(o, tr.tsMs, qty, o.limitPrice, 0, "touch_queue");
						}
					}
				} else {
					// Passive SELL NO fills only when a later trade strictly prints above limitPrice.
					if (tr.noPrice > o.limitPrice + 1e-9) {
						const qty = Math.min(o.remainingShares, tr.count);
						if (qty > 0) {
							fillOrder(o, tr.tsMs, qty, o.limitPrice, 0, "trade_through");
						}
					}
				}
			}

			restingOrders = restingOrders.filter((o) => o.remainingShares >= 1e-6);
		}
		pruneExpiredOrders(upToMs);
	};

	for (const nowMs of timeline) {
		if (nowMs <= prevDecisionMs) continue;
		prevDecisionMs = nowMs;

		// Step 1: Match all prints that occurred up to nowMs against resting orders.
		processTradesUpTo(nowMs);

		// Optional diagnostic taker flatten at T-12h (pays exact Kalshi taker fee!).
		if (
			options.flattenMode === "taker_t12h" &&
			!takerFlattened &&
			heldNoShares >= 1 &&
			(tape.callStartMs - nowMs) / 3_600_000 <= options.flattenHoursBeforeCall
		) {
			const bk = deriveBookAt(
				trades,
				candles,
				nowMs,
				effectiveConfig.maxBookAgeMs,
			);
			if (bk) {
				const exitShares = heldNoShares;
				const feeUsd = computeKalshiTakerFee(
					exitShares,
					bk.bestNoBid,
					options.feeRounding,
				);
				fillOrder(
					{
						orderId: `taker-flat-${tape.ticker}`,
						side: "SELL",
						limitPrice: bk.bestNoBid,
						remainingShares: exitShares,
						placedAtMs: nowMs,
						activeAtMs: nowMs,
						cancelAtMs: null,
						queueAheadShares: 0,
					},
					nowMs,
					exitShares,
					bk.bestNoBid,
					feeUsd,
					"taker_flatten",
				);
				restingOrders = [];
				takerFlattened = true;
				lastDecisionReason = "taker_flatten_t12h";
				continue;
			}
		}

		// Step 2: Assemble strictly PIT facts.
		const bk = deriveBookAt(
			trades,
			candles,
			nowMs,
			effectiveConfig.maxBookAgeMs,
		);
		const peerEstimate = settledIndex
			? buildPeerMentionBaseRateIndexed({
					index: settledIndex,
					word: tape.word,
					companySymbol: tape.symbol,
					excludeEventTicker: tape.eventTicker,
					nowMs,
					windowDays: options.peerWindowDays,
				})
			: buildPeerMentionBaseRate({
					settledHistory,
					word: tape.word,
					companySymbol: tape.symbol,
					excludeEventTicker: tape.eventTicker,
					nowMs,
					windowDays: options.peerWindowDays,
				});

		if (decisionYesMid === null && bk !== null) {
			decisionYesMid = bk.yesMid;
			decisionPeerYes = peerEstimate.shrunkPeerRateYes;
			decisionPeerSampleCount = peerEstimate.peerSampleCount;
			decisionEntryNoBid = bk.bestNoBid;
			const fv = computeMentionFairValue({
				yesMid: bk.yesMid,
				refNoPrice: 1 - bk.yesMid,
				peerEstimate,
				peerWeight: effectiveConfig.peerWeight,
				structuralYesBiasLogit: effectiveConfig.structuralYesBiasLogit,
				bestYesBidSize: bk.bestYesBidSize,
				bestNoBidSize: bk.bestNoBidSize,
				spreadCents: (bk.bestNoAsk - bk.bestNoBid) * 100,
				recentYesTakerShares: 0,
				recentYesMidJumpCents: 0,
			});
			decisionPHatYes = fv.pHatYes;
		}

		// Measure recent 5-minute YES taker flow + mid jump causally (only prints <= nowMs).
		let recentYesTakerShares = 0;
		let minRecentYes = Number.POSITIVE_INFINITY;
		let maxRecentYes = Number.NEGATIVE_INFINITY;
		for (let i = tradePtr - 1; i >= 0; i--) {
			const tr = trades[i];
			if (!tr || nowMs - tr.tsMs > 300_000) break;
			if (tr.takerSide === "yes") recentYesTakerShares += tr.count;
			if (tr.yesPrice < minRecentYes) minRecentYes = tr.yesPrice;
			if (tr.yesPrice > maxRecentYes) maxRecentYes = tr.yesPrice;
		}
		const recentYesMidJumpCents =
			Number.isFinite(minRecentYes) && Number.isFinite(maxRecentYes)
				? (maxRecentYes - minRecentYes) * 100
				: 0;

		const guard = evaluateEarningsAssignmentGuard(
			{
				eventTicker: tape.eventTicker,
				topicFactor: tape.topicFactor,
				topicCapBucket: resolvedTopicCapBucket,
				currentWordExposureUsd: costBoughtUsd,
				currentCallExposureUsd: prior.callUsd + costBoughtUsd,
				currentTopicExposureUsd: prior.topicUsd + costBoughtUsd,
				currentPortfolioExposureUsd: prior.portfolioUsd + costBoughtUsd,
				realizedDrawdownUsd: prior.drawdownUsd,
				feedAgeMs: bk ? nowMs - bk.observedAtMs : null,
				settledCallReturns: prior.settledCallReturns,
			},
			guardLimits,
		);
		if (
			guard.status === "halt" &&
			guard.haltReason !== "word_cap_exhausted" &&
			guard.haltReason !== "feed_stale_or_missing"
		) {
			hadGuardHalt = true;
			if (guardHaltReason === "none" && guard.haltReason !== "none") {
				guardHaltReason = guard.haltReason;
			}
		}

		const edgarFilingTriggered =
			options.edgarShieldEnabled &&
			tape.edgarReleaseMs !== null &&
			nowMs >= tape.edgarReleaseMs;

		const decisionInput = {
			ticker: tape.ticker,
			eventTicker: tape.eventTicker,
			symbol: tape.symbol,
			word: tape.word,
			callStartMs: tape.callStartMs,
			guardStatus: guard.status,
			guardEffectiveWordCapUsd: guard.effectiveWordCapUsd,
			edgarFilingTriggered,
			heldNoShares,
			ownOrders: restingOrders
				.filter((o) => o.cancelAtMs === null)
				.map((o) => ({
					orderId: o.orderId,
					side: o.side,
					limitPrice: o.limitPrice,
					shares: o.remainingShares,
				})),
			peerEstimate,
			recentYesTakerShares,
			recentYesMidJumpCents,
			nowMs,
			book: bk
				? {
						bestNoBid: bk.bestNoBid,
						bestNoAsk: bk.bestNoAsk,
						bestYesBidSize: bk.bestYesBidSize,
						bestNoBidSize: bk.bestNoBidSize,
						visibleNoBidDepthShares: bk.visibleNoBidDepthShares,
					}
				: null,
			bookObservedAtMs: bk ? bk.observedAtMs : null,
			shieldObservedAtMs: nowMs,
		};
		const decision =
			parsedFastConfig !== null
				? parsedFastConfig.success
					? planPassiveNoMention(decisionInput, parsedFastConfig.data)
					: {
							status: "blocked" as const,
							reason: "invalid_input",
							orders: [],
							cancellations: [],
							diagnostics: {},
						}
				: evaluateEarningsAlgorithm({
						definition: PASSIVE_NO_MENTION_DEFINITION,
						config: effectiveConfig,
						implementationRevision: options.implementationRevision,
						assignmentId: options.assignmentId,
						correlationId: `${tape.ticker}:${nowMs}`,
						input: decisionInput,
					}).decision;

		lastDecisionReason = decision.reason;
		if (decision.reason === "no_price_out_of_band") {
			hadLongshotGate = true;
		}

		// Schedule cancels with cancelLatencyMs.
		for (const cancel of decision.cancellations) {
			const target = restingOrders.find((o) => o.orderId === cancel.order_id);
			if (target && target.cancelAtMs === null) {
				target.cancelAtMs = nowMs + options.cancelLatencyMs;
				if (cancel.reason === "shield_edgar_filing_cancel") {
					ordersCanceledByShield += 1;
				} else if (cancel.reason === "shield_call_imminent_cancel") {
					ordersCanceledByPreCall += 1;
				}
			}
		}

		// Schedule new passive orders with placeLatencyMs.
		for (const ord of decision.orders) {
			orderSeq += 1;
			ordersPlaced += 1;
			restingOrders.push({
				orderId: `${tape.ticker}-${orderSeq}`,
				side: ord.side,
				limitPrice: ord.limit_price,
				remainingShares: ord.shares,
				placedAtMs: nowMs,
				activeAtMs: nowMs + options.placeLatencyMs,
				cancelAtMs: null,
				queueAheadShares: options.queueAheadShares,
			});
		}
	}

	// Process remaining prints during cancel latency tail up to call start (never past settlement).
	processTradesUpTo(tape.callStartMs + options.cancelLatencyMs);

	const settlementProceedsUsd = heldNoShares * yNo;
	const realizedNetPnlUsd =
		proceedsSoldUsd + settlementProceedsUsd - costBoughtUsd - totalFeesUsd;
	const netReturnOnCapital =
		costBoughtUsd > 0 ? realizedNetPnlUsd / costBoughtUsd : null;

	return {
		ticker: tape.ticker,
		eventTicker: tape.eventTicker,
		topicFactor: tape.topicFactor,
		topicCapBucket: resolvedTopicCapBucket,
		clockSource: tape.clockSource,
		resultYes: tape.resultYes,
		hadEdgarShield: tape.edgarReleaseMs !== null,
		hadGuardHalt,
		guardHaltReason,
		hadLongshotGate,
		ordersPlaced,
		ordersCanceledByShield,
		ordersCanceledByPreCall,
		filledBuyShares: fills
			.filter((f) => f.side === "BUY")
			.reduce((a, b) => a + b.shares, 0),
		filledSellShares: fills
			.filter((f) => f.side === "SELL")
			.reduce((a, b) => a + b.shares, 0),
		notionalBoughtUsd: costBoughtUsd,
		totalFeesUsd,
		realizedNetPnlUsd,
		netReturnOnCapital,
		fills,
		lastDecisionReason,
		brierMarket: decisionYesMid !== null ? brier(decisionYesMid, yYes) : null,
		brierPeer: decisionPeerYes !== null ? brier(decisionPeerYes, yYes) : null,
		logLossMarket:
			decisionYesMid !== null ? logLoss(decisionYesMid, yYes) : null,
		logLossPeer:
			decisionPeerYes !== null ? logLoss(decisionPeerYes, yYes) : null,
		decisionYesMid,
		decisionPeerYes,
		decisionPHatYes,
		decisionPeerSampleCount,
		decisionEntryNoBid,
	};
}

/**
 * Extract strictly PIT first-decision-tick observations on the Dev split
 * using exact replay parity with `simulateHistoricalMentionMarket`.
 */
export function extractDevCalibrationObservations(args: {
	readonly tapes: readonly HistoricalMentionMarketTape[];
	readonly settledHistory: readonly SettledMentionObservation[];
	readonly settledIndex?: SettledMentionIndex;
	readonly config: PassiveNoMentionConfig;
	readonly peerWindowDays: number;
	readonly edgarShieldEnabled?: boolean;
}): LogitShrinkageCalibrationObservation[] {
	const index =
		args.settledIndex ?? createSettledMentionIndex(args.settledHistory);
	const shieldOn = args.edgarShieldEnabled ?? true;
	const out: LogitShrinkageCalibrationObservation[] = [];

	for (const tape of args.tapes) {
		const trades = [...tape.trades].sort((a, b) => a.tsMs - b.tsMs);
		const candles = [...tape.candles].sort((a, b) => a.endTsMs - b.endTsMs);
		const entryStartMs =
			tape.callStartMs - args.config.entryWindowMaxHours * 3_600_000;
		const cutoffEndMs =
			shieldOn && tape.edgarReleaseMs !== null
				? Math.min(tape.callStartMs, tape.edgarReleaseMs + 10 * 60_000)
				: tape.callStartMs;

		const decisionSet = new Set<number>();
		for (const c of candles) {
			if (c.endTsMs >= entryStartMs && c.endTsMs <= cutoffEndMs) {
				decisionSet.add(c.endTsMs);
			}
		}
		for (const tr of trades) {
			if (tr.tsMs >= entryStartMs && tr.tsMs <= cutoffEndMs) {
				decisionSet.add(tr.tsMs);
			}
		}
		const timeline = [...decisionSet].sort((a, b) => a - b);
		for (const nowMs of timeline) {
			const bk = deriveBookAt(trades, candles, nowMs, args.config.maxBookAgeMs);
			if (bk === null) continue;
			const peerEstimate = buildPeerMentionBaseRateIndexed({
				index,
				word: tape.word,
				companySymbol: tape.symbol,
				excludeEventTicker: tape.eventTicker,
				nowMs,
				windowDays: args.peerWindowDays,
			});
			out.push({
				eventTicker: tape.eventTicker,
				yesMid: bk.yesMid,
				peerEstimate,
				resultYes: tape.resultYes,
			});
			break;
		}
	}
	return out;
}

/**
 * Chronological portfolio simulation enforcing concurrent call, topic-bucket,
 * and portfolio exposure caps using `resolveTopicCapBucket`.
 */
export function simulateMentionPortfolio(args: {
	readonly tapes: readonly HistoricalMentionMarketTape[];
	readonly settledHistory: readonly SettledMentionObservation[];
	readonly settledIndex?: SettledMentionIndex;
	readonly config: PassiveNoMentionConfig;
	readonly guardLimits: EarningsGuardLimits;
	readonly options: SimExecutionOptions;
	readonly topicCapMode?: TopicCapMode;
	readonly enforcePortfolioCaps?: boolean;
}): MarketSimulationOutcome[] {
	const index =
		args.settledIndex ?? createSettledMentionIndex(args.settledHistory);
	const enforceCaps = args.enforcePortfolioCaps !== false;
	const sorted = [...args.tapes].sort(
		(a, b) =>
			a.callStartMs - b.callStartMs ||
			a.eventTicker.localeCompare(b.eventTicker) ||
			a.ticker.localeCompare(b.ticker),
	);

	const active: Array<{
		settledAtMs: number;
		eventTicker: string;
		topicBucket: string;
		usd: number;
	}> = [];
	const outcomes: MarketSimulationOutcome[] = [];

	for (const tape of sorted) {
		const entryStartMs =
			tape.callStartMs - args.config.entryWindowMaxHours * 3_600_000;
		// Release exposures strictly settled before this market's entry window opens.
		if (enforceCaps && active.length > 0) {
			let keep = 0;
			for (let i = 0; i < active.length; i++) {
				const item = active[i] as (typeof active)[number];
				if (item.settledAtMs > entryStartMs) {
					active[keep++] = item;
				}
			}
			active.length = keep;
		}

		const topicBucket = resolveTopicCapBucket({
			topicFactor: tape.topicFactor,
			word: tape.word,
			eventTicker: tape.eventTicker,
			ticker: tape.ticker,
			mode: args.topicCapMode,
		});

		let callUsd = 0;
		let topicUsd = 0;
		let portfolioUsd = 0;
		if (enforceCaps) {
			for (const item of active) {
				portfolioUsd += item.usd;
				if (item.eventTicker === tape.eventTicker) callUsd += item.usd;
				if (item.topicBucket === topicBucket) topicUsd += item.usd;
			}
		}

		const outcome = simulateHistoricalMentionMarket({
			tape,
			settledHistory: args.settledHistory,
			settledIndex: index,
			config: args.config,
			guardLimits: args.guardLimits,
			options: args.options,
			topicCapBucket: topicBucket,
			priorExposure: {
				callUsd,
				topicUsd,
				portfolioUsd,
				drawdownUsd: 0,
				settledCallReturns: [],
			},
		});
		outcomes.push(outcome);
		if (enforceCaps && outcome.notionalBoughtUsd > 0) {
			active.push({
				settledAtMs: tape.settledAtMs,
				eventTicker: tape.eventTicker,
				topicBucket,
				usd: outcome.notionalBoughtUsd,
			});
		}
	}

	return outcomes;
}

const PRICE_BAND_ORDER: readonly PriceBandLabel[] = [
	"1c-10c",
	"11c-20c",
	"21c-50c",
	"51c-85c",
	"86c-99c",
];

function classifyPriceBand(noBid: number): PriceBandLabel {
	if (noBid <= 0.105) return "1c-10c";
	if (noBid <= 0.205) return "11c-20c";
	if (noBid <= 0.505) return "21c-50c";
	if (noBid <= 0.855) return "51c-85c";
	return "86c-99c";
}

export function summarizeSimulationOutcomes(args: {
	readonly outcomes: readonly MarketSimulationOutcome[];
	readonly guardLimits?: EarningsGuardLimits;
	readonly peerBlendWeight?: number;
}): BacktestSummaryStats {
	const { outcomes } = args;
	const peerBlendWeight = args.peerBlendWeight ?? 0.25;
	const byCall = new Map<
		string,
		{
			pnlUsd: number;
			boughtUsd: number;
			filled: boolean;
			brierDiffs: number[];
			llDiffs: number[];
			brierVsLin25Diffs: number[];
			llVsLin25Diffs: number[];
			brierLin25VsMktDiffs: number[];
			llLin25VsMktDiffs: number[];
		}
	>();

	const bands = new Map<
		PriceBandLabel,
		{
			markets: number;
			filledMarkets: number;
			totalShares: number;
			boughtUsd: number;
			netPnlUsd: number;
		}
	>();
	for (const band of PRICE_BAND_ORDER) {
		bands.set(band, {
			markets: 0,
			filledMarkets: 0,
			totalShares: 0,
			boughtUsd: 0,
			netPnlUsd: 0,
		});
	}

	const buyFills: SimulatedFillRecord[] = [];
	let totalOrdersPlaced = 0;
	let totalShieldCancels = 0;
	let totalBoughtUsd = 0;
	let totalFeesUsd = 0;
	let totalNetPnlUsd = 0;
	let filledMarkets = 0;
	let guardHaltedMarkets = 0;
	let topicCapHaltedMarkets = 0;
	let longshotGatedMarkets = 0;
	let maxTelescopeErr = 0;

	for (const o of outcomes) {
		totalOrdersPlaced += o.ordersPlaced;
		totalShieldCancels += o.ordersCanceledByShield;
		totalBoughtUsd += o.notionalBoughtUsd;
		totalFeesUsd += o.totalFeesUsd;
		totalNetPnlUsd += o.realizedNetPnlUsd;
		if (o.notionalBoughtUsd > 0) filledMarkets += 1;
		if (o.hadGuardHalt) guardHaltedMarkets += 1;
		if (o.guardHaltReason === "topic_factor_cap_exhausted") {
			topicCapHaltedMarkets += 1;
		}
		if (o.hadLongshotGate) longshotGatedMarkets += 1;

		if (o.decisionEntryNoBid !== null) {
			const band = classifyPriceBand(o.decisionEntryNoBid);
			const b = bands.get(band);
			if (b) {
				b.markets += 1;
				if (o.notionalBoughtUsd > 0) b.filledMarkets += 1;
				b.totalShares += o.filledBuyShares;
				b.boughtUsd += o.notionalBoughtUsd;
				b.netPnlUsd += o.realizedNetPnlUsd;
			}
		}

		let entry = byCall.get(o.eventTicker);
		if (!entry) {
			entry = {
				pnlUsd: 0,
				boughtUsd: 0,
				filled: false,
				brierDiffs: [],
				llDiffs: [],
				brierVsLin25Diffs: [],
				llVsLin25Diffs: [],
				brierLin25VsMktDiffs: [],
				llLin25VsMktDiffs: [],
			};
			byCall.set(o.eventTicker, entry);
		}
		entry.pnlUsd += o.realizedNetPnlUsd;
		entry.boughtUsd += o.notionalBoughtUsd;
		if (o.notionalBoughtUsd > 0) entry.filled = true;

		if (
			o.decisionYesMid !== null &&
			o.decisionPeerYes !== null &&
			o.brierMarket !== null &&
			o.brierPeer !== null &&
			o.logLossMarket !== null &&
			o.logLossPeer !== null
		) {
			const yYes = o.resultYes ? 1 : 0;
			const linear25 = clamp01(
				0.75 * o.decisionYesMid + 0.25 * o.decisionPeerYes,
			);
			const modelPred =
				o.decisionPHatYes !== null
					? clamp01(o.decisionPHatYes)
					: clamp01(
							(1 - peerBlendWeight) * o.decisionYesMid +
								peerBlendWeight * o.decisionPeerYes,
						);
			const bModel = brier(modelPred, yYes);
			const llModel = logLoss(modelPred, yYes);
			const bLin25 = brier(linear25, yYes);
			const llLin25 = logLoss(linear25, yYes);
			entry.brierDiffs.push(bModel - o.brierMarket);
			entry.llDiffs.push(llModel - o.logLossMarket);
			entry.brierVsLin25Diffs.push(bModel - bLin25);
			entry.llVsLin25Diffs.push(llModel - llLin25);
			entry.brierLin25VsMktDiffs.push(bLin25 - o.brierMarket);
			entry.llLin25VsMktDiffs.push(llLin25 - o.logLossMarket);
		}

		for (const f of o.fills) {
			if (f.markoutTelescopeErr > maxTelescopeErr) {
				maxTelescopeErr = f.markoutTelescopeErr;
			}
			if (f.side === "BUY") buyFills.push(f);
		}
	}

	const avgPerCall = (
		pick: (c: {
			brierDiffs: number[];
			llDiffs: number[];
			brierVsLin25Diffs: number[];
			llVsLin25Diffs: number[];
			brierLin25VsMktDiffs: number[];
			llLin25VsMktDiffs: number[];
		}) => number[],
	) =>
		[...byCall.values()]
			.map(pick)
			.filter((arr) => arr.length > 0)
			.map((arr) => arr.reduce((a, b) => a + b, 0) / arr.length);

	const callPnls = [...byCall.values()]
		.filter((c) => c.filled)
		.map((c) => c.pnlUsd);
	const callReturns = [...byCall.values()]
		.filter((c) => c.filled && c.boughtUsd > 0)
		.map((c) => c.pnlUsd / c.boughtUsd);
	const callBrierDiffs = avgPerCall((c) => c.brierDiffs);
	const callLlDiffs = avgPerCall((c) => c.llDiffs);
	const callBrierVsLin25 = avgPerCall((c) => c.brierVsLin25Diffs);
	const callLlVsLin25 = avgPerCall((c) => c.llVsLin25Diffs);
	const callBrierLin25VsMkt = avgPerCall((c) => c.brierLin25VsMktDiffs);
	const callLlLin25VsMkt = avgPerCall((c) => c.llLin25VsMktDiffs);

	const totalBuyShares = buyFills.reduce((a, b) => a + b.shares, 0);
	const weightedAvg = (fn: (f: SimulatedFillRecord) => number): number =>
		totalBuyShares > 0
			? (buyFills.reduce((a, b) => a + fn(b) * b.shares, 0) / totalBuyShares) *
				100
			: 0;

	const priceBandBreakdown: PriceBandBucketSummary[] = PRICE_BAND_ORDER.map(
		(band) => {
			const b = bands.get(band) as {
				markets: number;
				filledMarkets: number;
				totalShares: number;
				boughtUsd: number;
				netPnlUsd: number;
			};
			return {
				band,
				markets: b.markets,
				filledMarkets: b.filledMarkets,
				totalShares: Number(b.totalShares.toFixed(2)),
				boughtUsd: Number(b.boughtUsd.toFixed(2)),
				netPnlUsd: Number(b.netPnlUsd.toFixed(2)),
				roiPct: b.boughtUsd > 0 ? (b.netPnlUsd / b.boughtUsd) * 100 : 0,
			};
		},
	);

	const eProcess = args.guardLimits?.eProcess
		? evaluateSequentialEProcess(callReturns, args.guardLimits.eProcess)
		: null;

	return {
		totalMarkets: outcomes.length,
		eligibleCalls: byCall.size,
		filledMarkets,
		filledCalls: callPnls.length,
		fillRateMarkets: outcomes.length > 0 ? filledMarkets / outcomes.length : 0,
		totalOrdersPlaced,
		totalShieldCancels,
		totalBoughtUsd,
		totalFeesUsd,
		totalNetPnlUsd,
		roiPct: totalBoughtUsd > 0 ? (totalNetPnlUsd / totalBoughtUsd) * 100 : 0,
		callPnlUsd: computeClusterStats(callPnls),
		callReturn: computeClusterStats(callReturns),
		avgHalfSpreadCents: weightedAvg((f) => f.halfSpreadPerSh),
		avgIncentivesCents: weightedAvg((f) => f.incentivesPerSh),
		avgInstantTox60sCents: weightedAvg((f) => f.instantTox60sPerSh),
		avgMacroDrift60sCents: weightedAvg((f) => f.macroDrift60sPerSh),
		avgFeesCents: weightedAvg((f) => f.feesPerSh),
		avgNetPerShCents: weightedAvg((f) => f.netPnlPerSh),
		avgMarkout60sCents: weightedAvg((f) => f.midNoAt60s - f.fillPriceNo),
		avgMarkout5mCents: weightedAvg((f) => f.midNoAt5m - f.fillPriceNo),
		avgMarkout60mCents: weightedAvg((f) => f.midNoAt60m - f.fillPriceNo),
		maxTelescopeErr,
		brierDelta:
			callBrierDiffs.length > 0 ? computeClusterStats(callBrierDiffs) : null,
		logLossDelta:
			callLlDiffs.length > 0 ? computeClusterStats(callLlDiffs) : null,
		brierDeltaVsLinear25:
			callBrierVsLin25.length > 0
				? computeClusterStats(callBrierVsLin25)
				: null,
		logLossDeltaVsLinear25:
			callLlVsLin25.length > 0 ? computeClusterStats(callLlVsLin25) : null,
		brierLinear25VsMarket:
			callBrierLin25VsMkt.length > 0
				? computeClusterStats(callBrierLin25VsMkt)
				: null,
		logLossLinear25VsMarket:
			callLlLin25VsMkt.length > 0
				? computeClusterStats(callLlLin25VsMkt)
				: null,
		guardHaltedMarkets,
		topicCapHaltedMarkets,
		longshotGatedMarkets,
		priceBandBreakdown,
		eProcess,
	};
}
