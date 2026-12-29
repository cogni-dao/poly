// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/regime-band-maker`
 * Purpose: Pure Layer 3 logit-space regime-adaptive execution controller
 *   (`plannerEngine: "regime_band"`, `spike.5039`). Lives outside `planner/`
 *   and never imports `v3-intelligent.ts` or `rewards-overlay.ts`, preserving
 *   all existing planner digests (`ABSENT_IS_OLD`).
 *   Consumes:
 *     - Layer 1 calibrated probability (`MacroProbabilitySignal`, `spike.5025`)
 *     - Layer 2 causal pricing regime (`PricingRegimeSignal`, `spike.5041`)
 *     - Optional shared feature vector (`MarketFeatureVector`)
 *   Quotes strictly in logit belief space `x = ln(p/(1-p))` with terminal
 *   pin-gamma compression `sqrt(p(1-p)/tau)`, Moallemi-Yuan queue-value hold,
 *   fail-closed macro entry (zero blind `market_mid`), coherence/calendar
 *   shields, noise-vs-shock bounded stepped entries, dual `$0`-fee resets
 *   (free MERGE + `p_hat`-anchored post-only SELL TP), and asymmetric final
 *   third loser-cut / winner-hold control.
 * Scope: Pure. Zero I/O, zero clocks, zero randomness, zero mutable state.
 * Links: https://poly.cognidao.org/knowledge/macro-pricing-entry-contract,
 *   https://poly.cognidao.org/knowledge/logit-regime-execution-design,
 *   https://poly.cognidao.org/knowledge/prediction-market-mm-principles,
 *   https://poly.cognidao.org/knowledge/quant-mm-research-canon,
 *   https://poly.cognidao.org/work/items/spike.5039
 * @public
 */

import type { AlgorithmReasonClass } from "../contract";
import type { MarketMakerEntryPhase } from "./entry-config";
import {
	ageIsFresh,
	isDepthCollapsePauseActive,
	isMarketMakerEarlyLive,
	MARKET_MAKER_NOT_STARTED_PERIODS,
	MARKET_MAKER_STALE_AFTER_MS,
	MARKET_MAKER_VENUE_MIN_ORDER_USDC,
	type MarketMakerBookTop,
	type MarketMakerConfig,
	type MarketMakerInput,
	type MarketMakerOwnOrder,
	type MarketMakerQuote,
	type MarketMakerReason,
	type MarketMakerTokenFacts,
	tickScale,
	toTicks,
	unmatchedHeavyBasis,
} from "./planner/plan";

const EPS = 1e-9;
const PROB_MIN = 1e-4;
const PROB_MAX = 1 - PROB_MIN;
const MIN_TAU_EFF = 0.05;
const MIN_TAU_GAMMA = 0.01;
const CAP_DUST = 0.05;
const MS_PER_MIN = 60_000;

/** Layer 1 calibrated probability contract (`spike.5025`). */
export interface MacroProbabilitySignal {
	readonly pHat: number;
	readonly sigmaModel: number;
	readonly confidence: number;
	readonly observedAtMs: number;
	readonly sourceId: string;
	readonly velocityDivergence?: number | null | undefined;
}

/** Layer 2 causal pricing regime taxonomy (`spike.5041`, verbatim from `contrib-872417ef`). */
export type PricingRegime =
	| "stationary_chop"
	| "post_shock_overshoot"
	| "momentum_continuation"
	| "lead_flip_inflection"
	| "one_way_blowout";

/** Layer 2 causal pricing regime signal (`spike.5041`). */
export interface PricingRegimeSignal {
	readonly regime: PricingRegime;
	readonly trendScore: number;
	readonly reversionScore: number;
	readonly shockProb: number;
	readonly confidence: number;
	readonly warmedUp: boolean;
	readonly externalFairBasisCents: number | null;
	readonly observedAtMs?: number | undefined;
}

/** Optional Phase-1 `StreamingFeatureEngine` seam (`ABSENT_IS_OLD`). */
export interface MarketFeatureVector {
	readonly microPrice?: number | null | undefined;
	readonly l2Obi?: number | null | undefined;
	readonly ofi?: number | null | undefined;
	readonly bidDepth2c?: number | null | undefined;
	readonly askDepth2c?: number | null | undefined;
	readonly eventProbSum?: number | null | undefined;
	readonly pinGamma?: number | null | undefined;
	readonly calendarHazardActive?: boolean | undefined;
}

export const REGIME_BAND_REASONS = Object.freeze([
	"logit_chop_quoted",
	"logit_subsidy_quoted",
	"logit_overshoot_stepped",
	"logit_drift_shield",
	"logit_reduce_only_unwind",
	"logit_winner_hold",
	"calendar_hazard_freeze",
	"regime_signal_missing",
	"regime_not_warmed_up",
	"shock_blowout_freeze",
	"macro_anchor_missing",
	"macro_anchor_stale",
	"macro_confidence_low",
	"event_coherence_overround",
	"terminal_pin_reduce_only",
	"blowout_loss_cap",
] as const);

export type RegimeBandReason = (typeof REGIME_BAND_REASONS)[number];
export type RegimeBandAllReason = RegimeBandReason | MarketMakerReason;

export const REGIME_BAND_REASON_CLASSES = Object.freeze({
	logit_chop_quoted: "acting",
	logit_subsidy_quoted: "acting",
	logit_overshoot_stepped: "acting",
	logit_drift_shield: "acting",
	logit_reduce_only_unwind: "acting",
	logit_winner_hold: "expected_hold",
	calendar_hazard_freeze: "expected_hold",
	regime_signal_missing: "failure",
	regime_not_warmed_up: "expected_hold",
	shock_blowout_freeze: "expected_hold",
	macro_anchor_missing: "failure",
	macro_anchor_stale: "failure",
	macro_confidence_low: "expected_hold",
	event_coherence_overround: "expected_hold",
	terminal_pin_reduce_only: "expected_hold",
	blowout_loss_cap: "expected_hold",
} as const satisfies Record<RegimeBandReason, AlgorithmReasonClass>);

export type RegimeBandAnchorSource = "macro_p_hat" | "subsidy_micro" | "none";

export interface RegimeBandOwnOrder extends MarketMakerOwnOrder {
	readonly side?: "BUY" | "SELL" | undefined;
}

export interface RegimeBandState {
	readonly lastPhase: PricingRegime | "frozen" | "uninitialized";
	readonly lastAnchorPHat: number | null;
	readonly lastAnchorAtMs: number | null;
	readonly frozenReason: RegimeBandReason | null;
}

export const EMPTY_REGIME_BAND_STATE: RegimeBandState = Object.freeze({
	lastPhase: "uninitialized",
	lastAnchorPHat: null,
	lastAnchorAtMs: null,
	frozenReason: null,
});

export interface RegimeBandInput extends Omit<MarketMakerInput, "ownOrders"> {
	readonly ownOrders: readonly RegimeBandOwnOrder[];
	readonly endDateMs?: number | null | undefined;
	readonly probabilityModel?: MacroProbabilitySignal | null | undefined;
	readonly regimeSignal?: PricingRegimeSignal | null | undefined;
	readonly features?: MarketFeatureVector | null | undefined;
	readonly subsidyPositiveEv?: boolean | undefined;
	readonly queueAheadByOrderId?: Readonly<Record<string, number>> | undefined;
}

export interface RegimeBandConfig extends MarketMakerConfig {
	readonly entryPhase?: MarketMakerEntryPhase | undefined;
	readonly plannerEngine?: "regime_band" | undefined;
	readonly anchorMaxAgeMs?: number | undefined;
	readonly minAnchorConfidence?: number | undefined;
	readonly minSigmaLogit?: number | undefined;
	readonly riskAversionGamma?: number | undefined;
	readonly baseHalfSpreadLogit?: number | undefined;
	readonly edgeScaleSigma?: number | undefined;
	readonly overshootEntryEdgeCents?: number | undefined;
	readonly maxNoiseVelDivCentsPerSec?: number | undefined;
	readonly shockVelocityCentsPerSec?: number | undefined;
	readonly shockFreezeProb?: number | undefined;
	readonly minReversionScore?: number | undefined;
	readonly maxSteps?: number | undefined;
	readonly stepSpacingCents?: number | undefined;
	readonly stepSizeMult?: number | undefined;
	readonly pinGammaCapScale?: number | undefined;
	readonly terminalTauCutoff?: number | undefined;
	readonly maxEventProbSum?: number | undefined;
	readonly queueHoldMinEdgeCents?: number | undefined;
	readonly takeProfitCents?: number | undefined;
	readonly maxMergePairSum?: number | undefined;
	readonly maxScratchPairSum?: number | undefined;
	readonly maxMarketLossUsd?: number | undefined;
	readonly expectedDurationMin?: number | undefined;
	readonly chopLadderEnabled?: boolean | undefined;
	readonly reboundSellEdgeCents?: number | undefined;
}

export const REGIME_BAND_DEFAULTS = Object.freeze({
	anchorMaxAgeMs: 5_000,
	minAnchorConfidence: 0.5,
	minSigmaLogit: 0.08,
	riskAversionGamma: 0.5,
	baseHalfSpreadLogit: 0.04,
	edgeScaleSigma: 0.5,
	overshootEntryEdgeCents: 3,
	maxNoiseVelDivCentsPerSec: 0.8,
	shockVelocityCentsPerSec: 2.0,
	shockFreezeProb: 0.65,
	minReversionScore: 0.45,
	maxSteps: 2,
	stepSpacingCents: 3,
	stepSizeMult: 1.5,
	pinGammaCapScale: 0.4,
	terminalTauCutoff: 0.33,
	maxEventProbSum: 1.03,
	queueHoldMinEdgeCents: 0.25,
	takeProfitCents: 2,
	maxMergePairSum: 0.99,
	maxScratchPairSum: 1.02,
	maxMarketLossUsd: 12,
	expectedDurationMin: 135,
	chopLadderEnabled: true,
	reboundSellEdgeCents: 2,
});

export interface RegimeBandSellQuote {
	readonly tokenId: string;
	readonly outcome: string;
	readonly level: 0;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
	readonly side: "SELL";
	readonly positionBranch: "terminal_loser_cut" | "anchored_take_profit";
}

export interface RegimeBandCancel {
	readonly orderId: string;
	readonly tokenId: string;
	readonly level: number;
	readonly reason: RegimeBandAllReason | "stale_order" | "queue_edge_lost";
}

export interface RegimeBandDiagnostics {
	readonly anchorSource: RegimeBandAnchorSource;
	readonly regime: PricingRegime | null;
	readonly pAnchorA: number | null;
	readonly pMicroA: number | null;
	readonly sigmaLogit: number | null;
	readonly tau: number | null;
	readonly pinGamma: number | null;
	readonly effectiveCapShares: number | null;
	readonly reservationLogitA: number | null;
	readonly halfSpreadLogit: number | null;
	readonly bidA: number | null;
	readonly bidB: number | null;
	readonly unmatchedShares: readonly [number, number];
	readonly heavyStepCount: number;
	readonly vwapHeavy: number | null;
	readonly unrealizedLossUsd: number;
	readonly queueHeldOrderIds: readonly string[];
	readonly hedgeCapBound?: true;
	readonly hedgeLotsUnknown?: true;
}

export interface RegimeBandPlan {
	readonly status: "quoted" | "refused" | "blocked";
	readonly reason: RegimeBandAllReason;
	readonly detail: string | null;
	readonly quotes: readonly MarketMakerQuote[];
	readonly intents: readonly MarketMakerQuote[];
	readonly sellIntents: readonly RegimeBandSellQuote[];
	readonly takes: readonly [];
	readonly cancels: readonly RegimeBandCancel[];
	readonly diagnostics: RegimeBandDiagnostics;
}

export interface RegimeBandDecision {
	readonly plan: RegimeBandPlan;
	readonly nextState: RegimeBandState;
}

export interface LogitAsQuoteResult {
	readonly reservationLogitA: number;
	readonly halfSpreadLogit: number;
	readonly rawBidA: number;
	readonly rawAskA: number;
	readonly rawBidB: number;
}

const NUMERIC_BOUNDS: readonly (readonly [
	keyof RegimeBandConfig,
	number,
	number,
	boolean?,
])[] = [
	["anchorMaxAgeMs", 100, 600_000, true],
	["minAnchorConfidence", 0, 1],
	["minSigmaLogit", 0.01, 2],
	["riskAversionGamma", 0.01, 5],
	["baseHalfSpreadLogit", 0.005, 1],
	["edgeScaleSigma", 0, 5],
	["overshootEntryEdgeCents", 0.5, 25],
	["maxNoiseVelDivCentsPerSec", 0, 20],
	["shockVelocityCentsPerSec", 0.1, 50],
	["shockFreezeProb", 0.05, 1],
	["minReversionScore", 0, 1],
	["maxSteps", 0, 3, true],
	["stepSpacingCents", 0.5, 20],
	["stepSizeMult", 1, 2.5],
	["pinGammaCapScale", 0, 5],
	["terminalTauCutoff", 0.05, 0.8],
	["maxEventProbSum", 1.0, 1.2],
	["queueHoldMinEdgeCents", 0, 10],
	["takeProfitCents", 0.5, 25],
	["maxMergePairSum", 0.85, 1.05],
	["maxScratchPairSum", 0.9, 1.15],
	["maxMarketLossUsd", 0.5, 500],
	["expectedDurationMin", 5, 1_440],
	["reboundSellEdgeCents", 0.5, 25],
];

const VALID_REGIMES = new Set<PricingRegime>([
	"stationary_chop",
	"post_shock_overshoot",
	"momentum_continuation",
	"lead_flip_inflection",
	"one_way_blowout",
]);

const pos = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v) && v > 0;
const nn = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v) && v >= 0;
const clamp = (v: number, lo: number, hi: number): number =>
	Math.min(hi, Math.max(lo, v));
const roundUsdc = (v: number): number => Number(v.toFixed(6));
const fromTicks = (t: number, scale: number): number =>
	Number((t / scale).toFixed(Math.max(0, Math.ceil(Math.log10(scale)))));
const cmpId = (a: { orderId: string }, b: { orderId: string }): number =>
	a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0;

/** Logit belief transform `x = ln(p / (1 - p))`, clamped away from boundaries. */
export function logit(p: number): number {
	const pc = clamp(p, PROB_MIN, PROB_MAX);
	return Math.log(pc / (1 - pc));
}

/** Inverse logit `p = 1 / (1 + e^-x)`. */
export function sigmoid(x: number): number {
	if (x >= 20) return PROB_MAX;
	if (x <= -20) return PROB_MIN;
	return 1 / (1 + Math.exp(-x));
}

/** Terminal binary pin gamma `sqrt(p * (1 - p) / max(tau, 0.01))`. */
export function computePinGamma(p: number, tau: number): number {
	const pc = clamp(p, PROB_MIN, PROB_MAX);
	return Math.sqrt((pc * (1 - pc)) / Math.max(tau, MIN_TAU_GAMMA));
}

/** Stoikov top-of-book micro-price, preferring `features.microPrice` when valid. */
export function computeMicroPrice(
	bookA: MarketMakerBookTop,
	bookB?: MarketMakerBookTop | null,
	features?: MarketFeatureVector | null,
): number {
	if (
		features?.microPrice !== undefined &&
		features.microPrice !== null &&
		Number.isFinite(features.microPrice) &&
		features.microPrice > 0 &&
		features.microPrice < 1
	) {
		return features.microPrice;
	}
	const bidA = bookA.bestBid;
	const askA = bookA.bestAsk;
	const qBid = bookA.bestBidShares;
	const qAsk = bookA.bestAskShares;
	if (
		bidA !== null &&
		askA !== null &&
		qBid !== null &&
		qAsk !== null &&
		Number.isFinite(bidA) &&
		Number.isFinite(askA) &&
		Number.isFinite(qBid) &&
		Number.isFinite(qAsk) &&
		qBid + qAsk > 0
	) {
		return clamp(
			(askA * qBid + bidA * qAsk) / (qBid + qAsk),
			PROB_MIN,
			PROB_MAX,
		);
	}
	if (
		bidA !== null &&
		askA !== null &&
		Number.isFinite(bidA) &&
		Number.isFinite(askA)
	) {
		return clamp((bidA + askA) / 2, PROB_MIN, PROB_MAX);
	}
	if (
		bookB?.bestBid !== null &&
		bookB?.bestBid !== undefined &&
		bookB.bestAsk !== null &&
		bookB.bestAsk !== undefined
	) {
		return clamp(1 - (bookB.bestBid + bookB.bestAsk) / 2, PROB_MIN, PROB_MAX);
	}
	return 0.5;
}

/** Logit-Avellaneda-Stoikov reservation quote calculation around `pAnchorA`. */
export function computeLogitAsQuotes(params: {
	readonly pAnchorA: number;
	readonly qNorm: number;
	readonly sigmaLogit: number;
	readonly tau: number;
	readonly riskAversionGamma: number;
	readonly baseHalfSpreadLogit: number;
	readonly edgeScaleSigma: number;
}): LogitAsQuoteResult {
	const tauEff = Math.max(params.tau, MIN_TAU_EFF);
	const sigmaSqTau = params.sigmaLogit * params.sigmaLogit * tauEff;
	const q = clamp(params.qNorm, -1, 1);
	const reservationLogitA =
		logit(params.pAnchorA) - params.riskAversionGamma * q * sigmaSqTau;
	const halfSpreadLogit =
		params.baseHalfSpreadLogit +
		0.5 * params.riskAversionGamma * sigmaSqTau +
		params.edgeScaleSigma * params.sigmaLogit;
	const rawBidA = sigmoid(reservationLogitA - halfSpreadLogit);
	const rawAskA = sigmoid(reservationLogitA + halfSpreadLogit);
	const rawBidB = 1 - rawAskA;
	return {
		reservationLogitA,
		halfSpreadLogit,
		rawBidA,
		rawAskA,
		rawBidB,
	};
}

function resolveCfg(config: RegimeBandConfig) {
	const d = REGIME_BAND_DEFAULTS;
	return {
		anchorMaxAgeMs: config.anchorMaxAgeMs ?? d.anchorMaxAgeMs,
		minAnchorConfidence: config.minAnchorConfidence ?? d.minAnchorConfidence,
		minSigmaLogit: config.minSigmaLogit ?? d.minSigmaLogit,
		riskAversionGamma: config.riskAversionGamma ?? d.riskAversionGamma,
		baseHalfSpreadLogit: config.baseHalfSpreadLogit ?? d.baseHalfSpreadLogit,
		edgeScaleSigma: config.edgeScaleSigma ?? d.edgeScaleSigma,
		overshootEntryEdgeCents:
			config.overshootEntryEdgeCents ?? d.overshootEntryEdgeCents,
		maxNoiseVelDivCentsPerSec:
			config.maxNoiseVelDivCentsPerSec ?? d.maxNoiseVelDivCentsPerSec,
		shockVelocityCentsPerSec:
			config.shockVelocityCentsPerSec ?? d.shockVelocityCentsPerSec,
		shockFreezeProb: config.shockFreezeProb ?? d.shockFreezeProb,
		minReversionScore: config.minReversionScore ?? d.minReversionScore,
		maxSteps: config.maxSteps ?? d.maxSteps,
		stepSpacingCents: config.stepSpacingCents ?? d.stepSpacingCents,
		stepSizeMult: config.stepSizeMult ?? d.stepSizeMult,
		pinGammaCapScale: config.pinGammaCapScale ?? d.pinGammaCapScale,
		terminalTauCutoff: config.terminalTauCutoff ?? d.terminalTauCutoff,
		maxEventProbSum: config.maxEventProbSum ?? d.maxEventProbSum,
		queueHoldMinEdgeCents:
			config.queueHoldMinEdgeCents ?? d.queueHoldMinEdgeCents,
		takeProfitCents: config.takeProfitCents ?? d.takeProfitCents,
		maxMergePairSum: config.maxMergePairSum ?? d.maxMergePairSum,
		maxScratchPairSum: config.maxScratchPairSum ?? d.maxScratchPairSum,
		maxMarketLossUsd: config.maxMarketLossUsd ?? d.maxMarketLossUsd,
		expectedDurationMin: config.expectedDurationMin ?? d.expectedDurationMin,
		chopLadderEnabled: config.chopLadderEnabled ?? d.chopLadderEnabled,
		reboundSellEdgeCents: config.reboundSellEdgeCents ?? d.reboundSellEdgeCents,
	};
}

function validConfig(config: RegimeBandConfig): boolean {
	if (
		!pos(config.pairSum) ||
		config.pairSum >= 2 ||
		config.levels !== 1 ||
		!pos(config.sizeShares) ||
		!pos(config.maxSpreadCents) ||
		!pos(config.inventoryCapShares) ||
		!pos(config.marketCapUsd)
	) {
		return false;
	}
	if (
		config.chopLadderEnabled !== undefined &&
		typeof config.chopLadderEnabled !== "boolean"
	) {
		return false;
	}
	for (const [key, lo, hi, intOnly] of NUMERIC_BOUNDS) {
		const v = config[key];
		if (v === undefined) continue;
		if (
			typeof v !== "number" ||
			!Number.isFinite(v) ||
			v < lo ||
			v > hi ||
			(intOnly && !Number.isInteger(v))
		) {
			return false;
		}
	}
	if (
		config.minFairPrice !== undefined &&
		config.maxFairPrice !== undefined &&
		config.minFairPrice >= config.maxFairPrice
	) {
		return false;
	}
	return true;
}

function validOwnOrders(orders: readonly RegimeBandOwnOrder[]): boolean {
	return orders.every(
		(o) =>
			o !== null &&
			typeof o === "object" &&
			typeof o.orderId === "string" &&
			o.orderId.length > 0 &&
			typeof o.tokenId === "string" &&
			o.tokenId.length > 0 &&
			Number.isInteger(o.level) &&
			o.level >= 0 &&
			pos(o.limitPrice) &&
			o.limitPrice < 1 &&
			pos(o.shares) &&
			nn(o.placedAtMs) &&
			(o.side === undefined || o.side === "BUY" || o.side === "SELL"),
	);
}

function validProbabilitySignal(sig: MacroProbabilitySignal): boolean {
	return (
		typeof sig.pHat === "number" &&
		Number.isFinite(sig.pHat) &&
		sig.pHat > 0 &&
		sig.pHat < 1 &&
		typeof sig.sigmaModel === "number" &&
		Number.isFinite(sig.sigmaModel) &&
		sig.sigmaModel >= 0 &&
		typeof sig.confidence === "number" &&
		Number.isFinite(sig.confidence) &&
		sig.confidence >= 0 &&
		sig.confidence <= 1 &&
		typeof sig.observedAtMs === "number" &&
		Number.isFinite(sig.observedAtMs) &&
		typeof sig.sourceId === "string" &&
		sig.sourceId.length > 0 &&
		(sig.velocityDivergence === undefined ||
			sig.velocityDivergence === null ||
			Number.isFinite(sig.velocityDivergence))
	);
}

function validRegimeSignal(sig: PricingRegimeSignal): boolean {
	return (
		VALID_REGIMES.has(sig.regime) &&
		typeof sig.trendScore === "number" &&
		Number.isFinite(sig.trendScore) &&
		typeof sig.reversionScore === "number" &&
		Number.isFinite(sig.reversionScore) &&
		typeof sig.shockProb === "number" &&
		Number.isFinite(sig.shockProb) &&
		sig.shockProb >= 0 &&
		sig.shockProb <= 1 &&
		typeof sig.confidence === "number" &&
		Number.isFinite(sig.confidence) &&
		sig.confidence >= 0 &&
		sig.confidence <= 1 &&
		typeof sig.warmedUp === "boolean" &&
		(sig.observedAtMs === undefined || Number.isFinite(sig.observedAtMs))
	);
}

function emptyDiag(
	partial: Partial<RegimeBandDiagnostics> = {},
): RegimeBandDiagnostics {
	return {
		anchorSource: "none",
		regime: null,
		pAnchorA: null,
		pMicroA: null,
		sigmaLogit: null,
		tau: null,
		pinGamma: null,
		effectiveCapShares: null,
		reservationLogitA: null,
		halfSpreadLogit: null,
		bidA: null,
		bidB: null,
		unmatchedShares: [0, 0],
		heavyStepCount: 0,
		vwapHeavy: null,
		unrealizedLossUsd: 0,
		queueHeldOrderIds: [],
		...partial,
	};
}

function cancelAll(
	ownOrders: readonly RegimeBandOwnOrder[],
	reason: RegimeBandAllReason | "stale_order",
): RegimeBandCancel[] {
	return ownOrders
		.filter(
			(o) =>
				typeof o?.orderId === "string" &&
				typeof o?.tokenId === "string" &&
				Number.isFinite(o?.level),
		)
		.sort(cmpId)
		.map((o) => ({
			orderId: o.orderId,
			tokenId: o.tokenId,
			level: o.level,
			reason,
		}));
}

function stopDecision(
	status: "blocked" | "refused",
	ownOrders: readonly RegimeBandOwnOrder[],
	reason: RegimeBandAllReason,
	detail: string,
	state: RegimeBandState,
	diag: RegimeBandDiagnostics = emptyDiag(),
): RegimeBandDecision {
	return {
		plan: {
			status,
			reason,
			detail,
			quotes: [],
			intents: [],
			sellIntents: [],
			takes: [],
			cancels: cancelAll(ownOrders, reason),
			diagnostics: diag,
		},
		nextState: state,
	};
}

function holdOrCancelOpenings(
	ownOrders: readonly RegimeBandOwnOrder[],
	reason: RegimeBandAllReason,
	detail: string,
	state: RegimeBandState,
	diag: RegimeBandDiagnostics,
): RegimeBandDecision {
	const cancels = ownOrders
		.filter((o) => (o.side === "SELL" ? "SELL" : "BUY") === "BUY")
		.sort(cmpId)
		.map((o) => ({
			orderId: o.orderId,
			tokenId: o.tokenId,
			level: o.level,
			reason,
		}));
	return {
		plan: {
			status: "refused",
			reason,
			detail,
			quotes: [],
			intents: [],
			sellIntents: [],
			takes: [],
			cancels,
			diagnostics: diag,
		},
		nextState: state,
	};
}

function makeBuyQuote(
	token: MarketMakerTokenFacts,
	level: number,
	limitPrice: number,
	shares: number,
): MarketMakerQuote {
	return {
		tokenId: token.tokenId,
		outcome: token.outcome,
		level,
		limitPrice,
		shares,
		sizeUsdc: roundUsdc(shares * limitPrice),
	};
}

function makeSellQuote(
	token: MarketMakerTokenFacts,
	limitPrice: number,
	shares: number,
	branch: RegimeBandSellQuote["positionBranch"],
): RegimeBandSellQuote {
	return {
		tokenId: token.tokenId,
		outcome: token.outcome,
		level: 0,
		limitPrice,
		shares,
		sizeUsdc: roundUsdc(shares * limitPrice),
		side: "SELL",
		positionBranch: branch,
	};
}

function fitOrderSize(
	wantShares: number,
	price: number,
	minOrderShares: number,
	minOrderUsdc: number,
): number | null {
	if (!pos(wantShares) || !pos(price) || price >= 1) return null;
	const minForUsdc = minOrderUsdc > 0 ? minOrderUsdc / price : 0;
	const floor = Math.max(minOrderShares, minForUsdc);
	const rounded = Math.floor(wantShares + EPS);
	return rounded + EPS < floor ? null : rounded;
}

function computeTau(
	nowMs: number,
	endDateMs: number | null | undefined,
	startedAtMs: number | null | undefined,
	expectedDurationMin: number,
): number {
	const durMs = Math.max(1, expectedDurationMin * MS_PER_MIN);
	const hasValidEnd =
		typeof endDateMs === "number" &&
		Number.isFinite(endDateMs) &&
		(typeof startedAtMs !== "number" ||
			!Number.isFinite(startedAtMs) ||
			endDateMs > startedAtMs + 5 * MS_PER_MIN);
	if (hasValidEnd) {
		return clamp((endDateMs - nowMs) / durMs, 0, 1);
	}
	if (typeof startedAtMs === "number" && Number.isFinite(startedAtMs)) {
		const elapsed = Math.max(0, nowMs - startedAtMs);
		return clamp(1 - elapsed / durMs, 0, 1);
	}
	return 1;
}

function reconcileWithQueueHold(params: {
	readonly ownOrders: readonly RegimeBandOwnOrder[];
	readonly buys: readonly MarketMakerQuote[];
	readonly sells: readonly RegimeBandSellQuote[];
	readonly tokenAId: string;
	readonly topA: MarketMakerBookTop;
	readonly topB: MarketMakerBookTop;
	readonly pAnchorA: number;
	readonly scale: number;
	readonly queueHoldMinEdgeCents: number;
	readonly heldSide: "A" | "B" | "balanced";
	readonly vwapHeavy: number | null;
	readonly maxMergePairSum: number;
}): {
	readonly buyIntents: MarketMakerQuote[];
	readonly sellIntents: RegimeBandSellQuote[];
	readonly cancels: RegimeBandCancel[];
	readonly queueHeldOrderIds: string[];
} {
	const kept = new Set<string>();
	const queueHeldOrderIds: string[] = [];
	const buyIntents: MarketMakerQuote[] = [];
	const sellIntents: RegimeBandSellQuote[] = [];
	const minEdge = params.queueHoldMinEdgeCents / 100;

	const isHedgeMergeOk = (isA: boolean, limitPrice: number): boolean => {
		const isHedgeLeg =
			(params.heldSide === "A" && !isA) || (params.heldSide === "B" && isA);
		return (
			isHedgeLeg &&
			params.vwapHeavy !== null &&
			limitPrice + params.vwapHeavy <= params.maxMergePairSum + EPS
		);
	};

	const matchBuy = (q: MarketMakerQuote): boolean => {
		const isA = q.tokenId === params.tokenAId;
		const top = isA ? params.topA : params.topB;
		const pAnchorLeg = isA ? params.pAnchorA : 1 - params.pAnchorA;
		const wt = toTicks(q.limitPrice, params.scale);
		const topBidT =
			top.bestBid !== null ? toTicks(top.bestBid, params.scale) : null;
		const match = params.ownOrders
			.filter(
				(o) =>
					!kept.has(o.orderId) &&
					(o.side === "SELL" ? "SELL" : "BUY") === "BUY" &&
					o.tokenId === q.tokenId &&
					o.level === q.level,
			)
			.sort(cmpId)
			.find((o) => {
				const ot = toTicks(o.limitPrice, params.scale);
				if (wt === null || ot === null || topBidT === null) return false;
				if (Math.abs(o.shares - q.shares) > CAP_DUST) return false;
				if (ot > topBidT) return false;
				// Moallemi-Yuan queue-value hold: keep resting bid if edge stays positive
				// OR if it is a hedging leg that locks in a profitable free-MERGE pair.
				const edgeOk =
					pAnchorLeg - o.limitPrice >= minEdge - EPS ||
					isHedgeMergeOk(isA, o.limitPrice);
				const priceOk = ot <= wt + 1 && ot >= wt - 1;
				return edgeOk && priceOk;
			});
		if (match) {
			kept.add(match.orderId);
			queueHeldOrderIds.push(match.orderId);
			return true;
		}
		return false;
	};

	const matchSell = (s: RegimeBandSellQuote): boolean => {
		const isA = s.tokenId === params.tokenAId;
		const top = isA ? params.topA : params.topB;
		const pAnchorLeg = isA ? params.pAnchorA : 1 - params.pAnchorA;
		const wt = toTicks(s.limitPrice, params.scale);
		const topAskT =
			top.bestAsk !== null ? toTicks(top.bestAsk, params.scale) : null;
		const match = params.ownOrders
			.filter(
				(o) =>
					!kept.has(o.orderId) &&
					o.side === "SELL" &&
					o.tokenId === s.tokenId &&
					o.level === s.level,
			)
			.sort(cmpId)
			.find((o) => {
				const ot = toTicks(o.limitPrice, params.scale);
				if (wt === null || ot === null || topAskT === null) return false;
				if (Math.abs(o.shares - s.shares) > CAP_DUST) return false;
				if (ot < topAskT) return false;
				if (o.limitPrice + EPS < pAnchorLeg) return false;
				return Math.abs(wt - ot) <= 1;
			});
		if (match) {
			kept.add(match.orderId);
			return true;
		}
		return false;
	};

	for (const q of params.buys) {
		if (!matchBuy(q)) buyIntents.push(q);
	}
	for (const s of params.sells) {
		if (!matchSell(s)) sellIntents.push(s);
	}

	const cancels: RegimeBandCancel[] = params.ownOrders
		.filter((o) => !kept.has(o.orderId))
		.sort(cmpId)
		.map((o) => {
			const isA = o.tokenId === params.tokenAId;
			const pAnchorLeg = isA ? params.pAnchorA : 1 - params.pAnchorA;
			const edgeLost =
				(o.side === "SELL" ? "SELL" : "BUY") === "BUY" &&
				pAnchorLeg - o.limitPrice < minEdge - EPS &&
				!isHedgeMergeOk(isA, o.limitPrice);
			return {
				orderId: o.orderId,
				tokenId: o.tokenId,
				level: o.level,
				reason: edgeLost ? "queue_edge_lost" : "stale_order",
			};
		});

	return { buyIntents, sellIntents, cancels, queueHeldOrderIds };
}

/**
 * Pure, deterministic Layer 3 logit-space regime-adaptive execution controller.
 * Never enters on blind `market_mid`; requires fresh Layer 1 `probabilityModel`
 * (or explicit Lane A `subsidyPositiveEv` in `stationary_chop`) AND warmed Layer 2
 * `regimeSignal`.
 */
export function planRegimeBandMaker(
	input: RegimeBandInput,
	config: RegimeBandConfig,
	prevState: RegimeBandState = EMPTY_REGIME_BAND_STATE,
): RegimeBandDecision {
	const ownOrders = Array.isArray(input?.ownOrders) ? input.ownOrders : [];
	if (!Number.isFinite(input?.nowMs) || !validConfig(config)) {
		return stopDecision(
			"blocked",
			ownOrders,
			"invalid_input",
			"config",
			prevState,
		);
	}
	if (!validOwnOrders(ownOrders)) {
		return stopDecision(
			"blocked",
			ownOrders,
			"invalid_input",
			"own_orders",
			prevState,
		);
	}
	if (
		typeof input.conditionId !== "string" ||
		input.conditionId.length === 0 ||
		!Array.isArray(input.tokens) ||
		input.tokens.length !== 2 ||
		!input.account ||
		!Array.isArray(input.account.holdings)
	) {
		return stopDecision(
			"blocked",
			ownOrders,
			"invalid_input",
			"shape",
			prevState,
		);
	}
	const tokenA = input.tokens[0] as MarketMakerTokenFacts;
	const tokenB = input.tokens[1] as MarketMakerTokenFacts;
	if (!tokenA.tokenId || !tokenB.tokenId || tokenA.tokenId === tokenB.tokenId) {
		return stopDecision(
			"blocked",
			ownOrders,
			"invalid_input",
			"token_identity",
			prevState,
		);
	}

	const nowMs = input.nowMs;
	const cfg = resolveCfg(config);
	const staleAfterMs = MARKET_MAKER_STALE_AFTER_MS;
	const metaA = tokenA.metadata;
	const metaB = tokenB.metadata;
	if (!metaA || !metaB) {
		return stopDecision(
			"blocked",
			ownOrders,
			"missing_facts",
			"metadata",
			prevState,
		);
	}
	if (
		!ageIsFresh(metaA.observedAtMs, nowMs, staleAfterMs.metadata) ||
		!ageIsFresh(metaB.observedAtMs, nowMs, staleAfterMs.metadata)
	) {
		return stopDecision(
			"blocked",
			ownOrders,
			"stale_facts",
			"metadata",
			prevState,
		);
	}
	if (!metaA.acceptingOrders || !metaB.acceptingOrders) {
		return stopDecision(
			"refused",
			ownOrders,
			"game_over",
			"not_accepting_orders",
			prevState,
		);
	}

	const tickSize = metaA.tickSize;
	if (!pos(tickSize) || tickSize !== metaB.tickSize) {
		return stopDecision(
			"blocked",
			ownOrders,
			"invalid_input",
			"tick_size",
			prevState,
		);
	}
	const scale = tickScale(tickSize);
	if (scale === null) {
		return stopDecision(
			"blocked",
			ownOrders,
			"invalid_input",
			"tick_scale",
			prevState,
		);
	}
	const minOrderShares = Math.max(metaA.minOrderShares, metaB.minOrderShares);
	const minOrderUsdc = Math.max(
		metaA.minOrderUsdc ?? 0,
		metaB.minOrderUsdc ?? 0,
		MARKET_MAKER_VENUE_MIN_ORDER_USDC,
	);

	// Game lifecycle check
	const game = input.game;
	if (game?.ended) {
		return stopDecision("refused", ownOrders, "game_over", "ended", prevState);
	}
	if (game && !ageIsFresh(game.observedAtMs, nowMs, staleAfterMs.game)) {
		return stopDecision("blocked", ownOrders, "stale_facts", "game", prevState);
	}
	const entryPhase = config.entryPhase ?? "live";
	if (entryPhase === "live" && game) {
		const period = game.period?.trim() ?? "";
		const notStarted = MARKET_MAKER_NOT_STARTED_PERIODS.has(
			period.toLowerCase(),
		);
		const earlyLive = isMarketMakerEarlyLive(
			game.period,
			game.endedConfirmed === true,
			game.lifecyclePhase,
		);
		const startedLive =
			game.lifecyclePhase === "live" ||
			(game.startedAtMs !== null && game.startedAtMs <= nowMs);
		if (!earlyLive && !startedLive && (notStarted || period.length === 0)) {
			return stopDecision(
				"refused",
				ownOrders,
				"pre_game",
				"not_live",
				prevState,
			);
		}
	}

	// Book freshness & integrity
	const bookA = tokenA.book;
	const bookB = tokenB.book;
	if (!bookA || !bookB) {
		return stopDecision(
			"blocked",
			ownOrders,
			"missing_facts",
			"book",
			prevState,
		);
	}
	if (
		!ageIsFresh(bookA.observedAtMs, nowMs, staleAfterMs.book) ||
		!ageIsFresh(bookB.observedAtMs, nowMs, staleAfterMs.book)
	) {
		return stopDecision("blocked", ownOrders, "stale_facts", "book", prevState);
	}
	if (
		bookA.bestBid === null ||
		bookA.bestAsk === null ||
		bookB.bestBid === null ||
		bookB.bestAsk === null
	) {
		return stopDecision(
			"refused",
			ownOrders,
			"one_sided_book",
			"missing_top",
			prevState,
		);
	}
	if (
		!pos(bookA.bestBid) ||
		!pos(bookA.bestAsk) ||
		bookA.bestBid >= bookA.bestAsk ||
		!pos(bookB.bestBid) ||
		!pos(bookB.bestAsk) ||
		bookB.bestBid >= bookB.bestAsk
	) {
		return stopDecision(
			"blocked",
			ownOrders,
			"crossed_book",
			"invalid_top",
			prevState,
		);
	}

	// Depth collapse guard from core planner primitive
	if (
		isDepthCollapsePauseActive(
			tokenA,
			tokenB,
			nowMs,
			config.depthCollapsePauseMs,
		)
	) {
		return holdOrCancelOpenings(
			ownOrders,
			"depth_collapse_pause",
			"depth_collapse",
			{
				...prevState,
				lastPhase: "frozen",
				frozenReason: "shock_blowout_freeze",
			},
			emptyDiag(),
		);
	}

	const spreadACents = (bookA.bestAsk - bookA.bestBid) * 100;
	const spreadBCents = (bookB.bestAsk - bookB.bestBid) * 100;
	if (
		spreadACents > config.maxSpreadCents + EPS ||
		spreadBCents > config.maxSpreadCents + EPS
	) {
		return stopDecision(
			"refused",
			ownOrders,
			"spread_too_wide",
			`spread=${spreadACents.toFixed(1)}c`,
			prevState,
		);
	}

	const pMicroA = computeMicroPrice(bookA, bookB, input.features);
	const features = input.features ?? null;

	// 1. Calendar hazard shield (0 ms defense)
	if (features?.calendarHazardActive === true) {
		return holdOrCancelOpenings(
			ownOrders,
			"calendar_hazard_freeze",
			"scheduled_release_window",
			{
				...prevState,
				lastPhase: "frozen",
				frozenReason: "calendar_hazard_freeze",
			},
			emptyDiag({ pMicroA }),
		);
	}

	// 2. Layer 2 causal pricing regime gate (fail-closed)
	const regimeSig = input.regimeSignal ?? null;
	if (!regimeSig || !validRegimeSignal(regimeSig)) {
		return stopDecision(
			"blocked",
			ownOrders,
			"regime_signal_missing",
			"invalid_or_missing",
			{
				...prevState,
				lastPhase: "frozen",
				frozenReason: "regime_signal_missing",
			},
			emptyDiag({ pMicroA }),
		);
	}
	if (!regimeSig.warmedUp) {
		return stopDecision(
			"refused",
			ownOrders,
			"regime_not_warmed_up",
			regimeSig.regime,
			{
				...prevState,
				lastPhase: "frozen",
				frozenReason: "regime_not_warmed_up",
			},
			emptyDiag({ pMicroA, regime: regimeSig.regime }),
		);
	}

	// 3. Hard blowout / shock / exogenous jump velocity freeze
	const probSig = input.probabilityModel ?? null;
	const velDiv =
		probSig &&
		typeof probSig.velocityDivergence === "number" &&
		Number.isFinite(probSig.velocityDivergence)
			? probSig.velocityDivergence
			: null;
	const exogenousJump =
		velDiv !== null && Math.abs(velDiv) >= cfg.shockVelocityCentsPerSec;
	if (
		regimeSig.regime === "one_way_blowout" ||
		regimeSig.shockProb >= cfg.shockFreezeProb ||
		exogenousJump
	) {
		return holdOrCancelOpenings(
			ownOrders,
			"shock_blowout_freeze",
			exogenousJump ? "velocity_shock" : regimeSig.regime,
			{
				...prevState,
				lastPhase: "frozen",
				frozenReason: "shock_blowout_freeze",
			},
			emptyDiag({ pMicroA, regime: regimeSig.regime }),
		);
	}

	// 4. Fail-Closed Entry Law (ZERO blind market_mid)
	let anchorSource: RegimeBandAnchorSource = "none";
	let pAnchorA: number | null = null;
	let sigmaLogit = cfg.minSigmaLogit;
	if (probSig !== null && probSig !== undefined) {
		if (!validProbabilitySignal(probSig)) {
			return stopDecision(
				"blocked",
				ownOrders,
				"macro_anchor_missing",
				"invalid_signal",
				prevState,
				emptyDiag({ pMicroA, regime: regimeSig.regime }),
			);
		}
		if (!ageIsFresh(probSig.observedAtMs, nowMs, cfg.anchorMaxAgeMs)) {
			return stopDecision(
				"blocked",
				ownOrders,
				"macro_anchor_stale",
				`ageMs=${Math.round(nowMs - probSig.observedAtMs)}`,
				prevState,
				emptyDiag({ pMicroA, regime: regimeSig.regime }),
			);
		}
		if (probSig.confidence < cfg.minAnchorConfidence) {
			return stopDecision(
				"refused",
				ownOrders,
				"macro_confidence_low",
				`conf=${probSig.confidence.toFixed(2)}`,
				prevState,
				emptyDiag({ pMicroA, regime: regimeSig.regime }),
			);
		}
		anchorSource = "macro_p_hat";
		pAnchorA = clamp(probSig.pHat, PROB_MIN, PROB_MAX);
		sigmaLogit = Math.max(probSig.sigmaModel, cfg.minSigmaLogit);
	} else if (
		input.subsidyPositiveEv === true &&
		regimeSig.regime === "stationary_chop" &&
		(features?.eventProbSum === undefined ||
			features.eventProbSum === null ||
			features.eventProbSum <= cfg.maxEventProbSum + EPS)
	) {
		anchorSource = "subsidy_micro";
		pAnchorA = pMicroA;
		sigmaLogit = cfg.minSigmaLogit;
	} else {
		return stopDecision(
			"blocked",
			ownOrders,
			"macro_anchor_missing",
			"no_p_hat_or_subsidy",
			prevState,
			emptyDiag({ pMicroA, regime: regimeSig.regime }),
		);
	}

	const nextState: RegimeBandState = {
		lastPhase: regimeSig.regime,
		lastAnchorPHat: pAnchorA,
		lastAnchorAtMs: probSig ? probSig.observedAtMs : nowMs,
		frozenReason: null,
	};

	// 5. Inventory & FIFO unmatched basis
	const holdA = input.account.holdings.find(
		(h) => h.tokenId === tokenA.tokenId,
	);
	const holdB = input.account.holdings.find(
		(h) => h.tokenId === tokenB.tokenId,
	);
	const sharesA = holdA && pos(holdA.shares) ? holdA.shares : 0;
	const sharesB = holdB && pos(holdB.shares) ? holdB.shares : 0;
	const matched = Math.min(sharesA, sharesB);
	const unmA = Math.max(0, sharesA - matched);
	const unmB = Math.max(0, sharesB - matched);
	const heldSide: "A" | "B" | "balanced" =
		unmA > unmB + CAP_DUST ? "A" : unmB > unmA + CAP_DUST ? "B" : "balanced";
	const heavyShares = heldSide === "A" ? unmA : heldSide === "B" ? unmB : 0;
	const heavyHold =
		heldSide === "A" ? holdA : heldSide === "B" ? holdB : undefined;
	const vwapHeavyFallback =
		heavyHold && heavyHold.shares > EPS
			? heavyHold.costUsdc / heavyHold.shares
			: null;
	const basisPrice =
		heavyShares > EPS && heavyHold
			? unmatchedHeavyBasis(
					{
						shares: heavyHold.shares,
						costUsdc: heavyHold.costUsdc,
						lots: heavyHold.lots,
					},
					heavyShares,
				)
			: null;
	const hedgeLotsUnknown = Boolean(
		heavyShares > EPS && heavyHold !== undefined && basisPrice === null,
	);
	const rawVwapHeavy = basisPrice !== null ? basisPrice : vwapHeavyFallback;
	const vwapHeavy =
		heavyShares > EPS && rawVwapHeavy !== null
			? clamp(rawVwapHeavy, 0.01, 0.99)
			: null;
	const heavyAnchor =
		heldSide === "A" ? pAnchorA : heldSide === "B" ? 1 - pAnchorA : 0.5;
	const unrealizedLossUsd =
		heavyShares > EPS && vwapHeavy !== null
			? Math.max(0, (vwapHeavy - heavyAnchor) * heavyShares)
			: 0;

	// 6. Time-to-expiry & terminal pin-gamma cap scaling
	const tau = computeTau(
		nowMs,
		input.endDateMs,
		game?.startedAtMs,
		cfg.expectedDurationMin,
	);
	const pinGamma =
		features?.pinGamma !== undefined &&
		features.pinGamma !== null &&
		Number.isFinite(features.pinGamma) &&
		features.pinGamma >= 0
			? features.pinGamma
			: computePinGamma(pAnchorA, tau);
	const effectiveCapShares = Math.max(
		minOrderShares,
		Math.floor(
			config.inventoryCapShares / (1 + cfg.pinGammaCapScale * pinGamma),
		),
	);
	const qNorm = clamp((unmA - unmB) / Math.max(effectiveCapShares, 1), -1, 1);

	const baseAsQuotes = computeLogitAsQuotes({
		pAnchorA,
		qNorm,
		sigmaLogit,
		tau,
		riskAversionGamma: cfg.riskAversionGamma,
		baseHalfSpreadLogit: cfg.baseHalfSpreadLogit,
		edgeScaleSigma: cfg.edgeScaleSigma,
	});
	// Effective inventory skew floor so holding inventory shifts reservation >= 1-2c
	// even when sigmaLogit is small (0.12 -> 0.45 inside skew term only; spread unchanged).
	const SKEW_MIN_SIGMA = 0.45;
	const tauEff = Math.max(tau, MIN_TAU_EFF);
	const extraSkew =
		heldSide !== "balanced"
			? cfg.riskAversionGamma *
				qNorm *
				Math.max(0, SKEW_MIN_SIGMA * SKEW_MIN_SIGMA - sigmaLogit * sigmaLogit) *
				tauEff
			: 0;
	const skewedResLogitA = baseAsQuotes.reservationLogitA - extraSkew;
	const asQuotes: LogitAsQuoteResult =
		extraSkew === 0
			? baseAsQuotes
			: {
					reservationLogitA: skewedResLogitA,
					halfSpreadLogit: baseAsQuotes.halfSpreadLogit,
					rawBidA: sigmoid(skewedResLogitA - baseAsQuotes.halfSpreadLogit),
					rawAskA: sigmoid(skewedResLogitA + baseAsQuotes.halfSpreadLogit),
					rawBidB: 1 - sigmoid(skewedResLogitA + baseAsQuotes.halfSpreadLogit),
				};

	const minFair = config.minFairPrice ?? 0.2;
	const maxFair = config.maxFairPrice ?? 0.8;
	const inTerminalPin = tau < cfg.terminalTauCutoff;
	const outOfFairBand = pAnchorA < minFair || pAnchorA > maxFair;
	const overroundBlocked =
		features?.eventProbSum !== undefined &&
		features.eventProbSum !== null &&
		Number.isFinite(features.eventProbSum) &&
		features.eventProbSum > cfg.maxEventProbSum + EPS;
	const lossCapBreached = unrealizedLossUsd >= cfg.maxMarketLossUsd - EPS;

	const vwapA = holdA && holdA.shares > EPS ? holdA.costUsdc / holdA.shares : 0;
	const vwapB = holdB && holdB.shares > EPS ? holdB.costUsdc / holdB.shares : 0;
	// Recycled unmatched risk cap: risk-free matched (MERGEable) pairs never consume marketCapUsd.
	const unmatchedCostUsed =
		unmA * (heldSide === "A" && vwapHeavy !== null ? vwapHeavy : vwapA) +
		unmB * (heldSide === "B" && vwapHeavy !== null ? vwapHeavy : vwapB);

	const buyQuotes: MarketMakerQuote[] = [];
	const sellQuotes: RegimeBandSellQuote[] = [];
	let reason: RegimeBandAllReason =
		anchorSource === "subsidy_micro"
			? "logit_subsidy_quoted"
			: "logit_chop_quoted";
	let detail: string | null = anchorSource;
	let heavyStepCount = 0;
	let hedgeCapBound = false;

	const topBidAT = toTicks(bookA.bestBid, scale) as number;
	const topAskAT = toTicks(bookA.bestAsk, scale) as number;
	const topBidBT = toTicks(bookB.bestBid, scale) as number;
	const topAskBT = toTicks(bookB.bestAsk, scale) as number;

	// Helper: reduce-only exits (free MERGE opposite leg + p_hat-anchored SELL TP / cut)
	const addAnchoredSell = (
		branch: RegimeBandSellQuote["positionBranch"],
		floorPx: number,
	) => {
		if (heldSide === "balanced" || heavyShares <= CAP_DUST) return;
		const heavyTok = heldSide === "A" ? tokenA : tokenB;
		const topAskT = heldSide === "A" ? topAskAT : topAskBT;
		const askT = Math.max(topAskT, Math.ceil(floorPx * scale - EPS));
		if (askT >= scale) return;
		const askPx = fromTicks(askT, scale);
		const sh = fitOrderSize(
			Math.min(heavyShares, config.sizeShares),
			askPx,
			minOrderShares,
			minOrderUsdc,
		);
		if (sh !== null)
			sellQuotes.push(makeSellQuote(heavyTok, askPx, sh, branch));
	};

	const addMergeBid = (maxPairSum: number, requireTopJoin = false): boolean => {
		if (
			heldSide === "balanced" ||
			heavyShares <= CAP_DUST ||
			vwapHeavy === null
		)
			return false;
		const lightTok = heldSide === "A" ? tokenB : tokenA;
		const lightTopBidT = heldSide === "A" ? topBidBT : topBidAT;
		const lightTopBid = fromTicks(lightTopBidT, scale);
		const maxMergePx = maxPairSum - vwapHeavy;
		if (maxMergePx <= 0) {
			hedgeCapBound = true;
			return false;
		}
		if (
			requireTopJoin &&
			(vwapHeavy + lightTopBid > maxPairSum + EPS ||
				lightTopBid < minFair - EPS)
		) {
			return false;
		}
		const maxMergeT = Math.floor(maxMergePx * scale + EPS);
		const bidT = Math.min(lightTopBidT, maxMergeT);
		if (bidT <= 0) {
			hedgeCapBound = true;
			return false;
		}
		const bidPx = fromTicks(bidT, scale);
		const sh = fitOrderSize(
			Math.min(heavyShares, config.sizeShares),
			bidPx,
			minOrderShares,
			minOrderUsdc,
		);
		if (sh === null) return false;
		buyQuotes.push(makeBuyQuote(lightTok, 0, bidPx, sh));
		return true;
	};

	if (lossCapBreached) {
		reason = "blowout_loss_cap";
		detail = `loss=${unrealizedLossUsd.toFixed(2)}`;
		if (!addMergeBid(cfg.maxScratchPairSum, true)) {
			addAnchoredSell("terminal_loser_cut", heavyAnchor);
		}
	} else if (inTerminalPin || outOfFairBand) {
		const heavyMicro = heldSide === "A" ? pMicroA : 1 - pMicroA;
		if (heldSide !== "balanced" && vwapHeavy !== null) {
			if (heavyAnchor > 0.65 && heavyAnchor > heavyMicro) {
				// Winner: hold to $1.00 — do not sell early
				reason = "logit_winner_hold";
				detail = `tau=${tau.toFixed(2)}`;
			} else if (heavyAnchor < vwapHeavy || heavyAnchor < 0.35) {
				reason = "terminal_pin_reduce_only";
				detail = `loser_cut_tau=${tau.toFixed(2)}`;
				if (!addMergeBid(cfg.maxScratchPairSum, true)) {
					addAnchoredSell("terminal_loser_cut", heavyAnchor);
				}
			} else {
				reason = "terminal_pin_reduce_only";
				detail = `tau=${tau.toFixed(2)}`;
				addMergeBid(cfg.maxMergePairSum, true);
			}
		} else {
			reason = "terminal_pin_reduce_only";
			detail = `flat_tau=${tau.toFixed(2)}`;
		}
	} else if (overroundBlocked) {
		reason = "event_coherence_overround";
		detail = `sum=${features?.eventProbSum?.toFixed(3)}`;
		addMergeBid(cfg.maxMergePairSum);
	} else if (
		regimeSig.regime === "momentum_continuation" ||
		regimeSig.regime === "lead_flip_inflection"
	) {
		// Pull losing-side bid; never chase momentum without macro underpricing.
		reason = "logit_drift_shield";
		detail = `${regimeSig.regime}:trend=${regimeSig.trendScore.toFixed(2)}`;
		const alignedIsA = regimeSig.trendScore >= 0;
		const pAnchorAligned = alignedIsA ? pAnchorA : 1 - pAnchorA;
		const pMicroAligned = alignedIsA ? pMicroA : 1 - pMicroA;
		const hasMacroDriftEdge =
			anchorSource === "macro_p_hat" &&
			pAnchorAligned - pMicroAligned >= cfg.overshootEntryEdgeCents / 100;
		const holdingLoser =
			(alignedIsA && heldSide === "B") || (!alignedIsA && heldSide === "A");
		if (holdingLoser) {
			if (!addMergeBid(cfg.maxScratchPairSum, true)) {
				addAnchoredSell("terminal_loser_cut", heavyAnchor);
			}
		} else if (hasMacroDriftEdge) {
			const alignedTok = alignedIsA ? tokenA : tokenB;
			const alignedRawBid = alignedIsA ? asQuotes.rawBidA : asQuotes.rawBidB;
			const alignedTopBidT = alignedIsA ? topBidAT : topBidBT;
			const alignedUnm = alignedIsA ? unmA : unmB;
			const bidT = Math.min(
				alignedTopBidT,
				Math.floor(alignedRawBid * scale + EPS),
			);
			const remCap = Math.max(0, effectiveCapShares - alignedUnm);
			if (bidT > 0 && remCap >= minOrderShares) {
				const px = fromTicks(bidT, scale);
				const sh = fitOrderSize(
					Math.min(config.sizeShares, remCap),
					px,
					minOrderShares,
					minOrderUsdc,
				);
				if (sh !== null) buyQuotes.push(makeBuyQuote(alignedTok, 0, px, sh));
			}
		}
	} else {
		// Stationary chop or post-shock overshoot (First 2/3)
		const edgeA = pAnchorA - pMicroA;
		const edgeB = 1 - pAnchorA - (1 - pMicroA);
		const overshootSide: "A" | "B" | null =
			edgeA >= cfg.overshootEntryEdgeCents / 100
				? "A"
				: edgeB >= cfg.overshootEntryEdgeCents / 100
					? "B"
					: null;
		const noiseVelOk =
			velDiv === null || Math.abs(velDiv) <= cfg.maxNoiseVelDivCentsPerSec;
		const allowStepping =
			overshootSide !== null &&
			anchorSource === "macro_p_hat" &&
			noiseVelOk &&
			regimeSig.shockProb < cfg.shockFreezeProb * 0.6 &&
			(regimeSig.regime === "post_shock_overshoot" ||
				(regimeSig.regime === "stationary_chop" &&
					regimeSig.reversionScore >= cfg.minReversionScore));

		if (allowStepping && overshootSide !== null) {
			reason = "logit_overshoot_stepped";
			detail = `${overshootSide}:edge=${((overshootSide === "A" ? edgeA : edgeB) * 100).toFixed(1)}c`;
			const isA = overshootSide === "A";
			const tok = isA ? tokenA : tokenB;
			const topBidT = isA ? topBidAT : topBidBT;
			const rawBid = isA ? asQuotes.rawBidA : asQuotes.rawBidB;
			const sideUnm = isA ? unmA : unmB;
			const stepSpacingT = Math.max(
				1,
				Math.round((cfg.stepSpacingCents / 100) * scale),
			);
			const baseBidT = Math.min(topBidT, Math.floor(rawBid * scale + EPS));
			let remCap = Math.max(0, effectiveCapShares - sideUnm);
			for (let k = 0; k < Math.max(1, cfg.maxSteps); k++) {
				const lvT = baseBidT - k * stepSpacingT;
				if (lvT <= 0 || remCap < minOrderShares) break;
				const px = fromTicks(lvT, scale);
				const want = Math.round(config.sizeShares * cfg.stepSizeMult ** k);
				const sh = fitOrderSize(
					Math.min(want, remCap),
					px,
					minOrderShares,
					minOrderUsdc,
				);
				if (sh === null) break;
				buyQuotes.push(makeBuyQuote(tok, k, px, sh));
				remCap -= sh;
				heavyStepCount += 1;
			}
			// Single-exit rule: prefer free MERGE hedge; only post SELL TP if MERGE wasn't placed.
			if (heldSide !== "balanced" && vwapHeavy !== null) {
				const mergePlaced = addMergeBid(cfg.maxMergePairSum, true);
				if (!mergePlaced) {
					const tpFloor = Math.max(
						heavyAnchor,
						vwapHeavy + cfg.takeProfitCents / 100,
					);
					addAnchoredSell("anchored_take_profit", tpFloor);
				}
			}
		} else {
			// Two-sided Logit-AS quoting + free MERGE recycling + bounded stepped dip ladder
			const heavyTopAsk = fromTicks(
				heldSide === "A" ? topAskAT : topAskBT,
				scale,
			);
			const lightTopBid = fromTicks(
				heldSide === "A" ? topBidBT : topBidAT,
				scale,
			);
			const sellProfit =
				vwapHeavy !== null
					? Math.max(heavyAnchor, heavyTopAsk) - vwapHeavy
					: -1;
			const mergeProfit =
				vwapHeavy !== null ? 1 - (vwapHeavy + lightTopBid) : -1;
			const preferReboundSell =
				anchorSource === "macro_p_hat" &&
				heldSide !== "balanced" &&
				vwapHeavy !== null &&
				heavyAnchor >= vwapHeavy + cfg.reboundSellEdgeCents / 100 - EPS &&
				sellProfit > mergeProfit + 0.005;

			// Fixes H & I: stop re-laddering an underwater/budget-capped heavy side, and widen light-side hedge to maxScratchPairSum while underwater.
			const heavyUnderwater =
				heldSide !== "balanced" &&
				vwapHeavy !== null &&
				heavyAnchor < vwapHeavy - 0.03 - EPS;
			const effectivePairCap = heavyUnderwater
				? cfg.maxScratchPairSum
				: cfg.maxMergePairSum;
			const maxHeavyBudget =
				config.sizeShares * (1 + Math.max(1, cfg.maxSteps));
			const heavyBandFloor =
				vwapHeavy !== null
					? vwapHeavy -
						(cfg.stepSpacingCents * Math.max(1, cfg.maxSteps) + 1) / 100
					: 0;
			const stopHeavyAdd =
				heldSide !== "balanced" &&
				(heavyUnderwater ||
					(vwapHeavy !== null && heavyAnchor < heavyBandFloor - EPS) ||
					heavyShares >= maxHeavyBudget - CAP_DUST);

			let bidAT = Math.min(
				topBidAT,
				Math.floor(asQuotes.rawBidA * scale + EPS),
			);
			let bidBT = Math.min(
				topBidBT,
				Math.floor(asQuotes.rawBidB * scale + EPS),
			);
			if (stopHeavyAdd) {
				if (heldSide === "A") bidAT = 0;
				else bidBT = 0;
			}
			if (heldSide === "A" && vwapHeavy !== null) {
				const maxMergePxB = effectivePairCap - vwapHeavy;
				bidBT = preferReboundSell
					? 0
					: maxMergePxB > 0
						? Math.min(topBidBT, Math.floor(maxMergePxB * scale + EPS))
						: 0;
				if (!preferReboundSell && bidBT <= 0) hedgeCapBound = true;
			} else if (heldSide === "B" && vwapHeavy !== null) {
				const maxMergePxA = effectivePairCap - vwapHeavy;
				bidAT = preferReboundSell
					? 0
					: maxMergePxA > 0
						? Math.min(topBidAT, Math.floor(maxMergePxA * scale + EPS))
						: 0;
				if (!preferReboundSell && bidAT <= 0) hedgeCapBound = true;
			}
			const maxPairT = Math.floor(effectivePairCap * scale + EPS);
			if (bidAT > 0 && bidBT > 0 && bidAT + bidBT > maxPairT) {
				const trim = bidAT + bidBT - maxPairT;
				if (heldSide === "A") {
					const cutA = Math.min(trim, Math.max(0, bidAT - 1));
					bidAT -= cutA;
					bidBT -= trim - cutA;
				} else if (heldSide === "B") {
					const cutB = Math.min(trim, Math.max(0, bidBT - 1));
					bidBT -= cutB;
					bidAT -= trim - cutB;
				} else {
					const half = Math.ceil(trim / 2);
					bidAT -= half;
					bidBT -= trim - half;
				}
			}
			let remUsdc = Math.max(0, config.marketCapUsd - unmatchedCostUsed);
			let usedA = 0;
			let usedB = 0;

			if (bidAT > 0 && effectiveCapShares - unmA >= minOrderShares) {
				const pxA = fromTicks(bidAT, scale);
				const shA = fitOrderSize(
					Math.min(config.sizeShares, effectiveCapShares - unmA, remUsdc / pxA),
					pxA,
					minOrderShares,
					minOrderUsdc,
				);
				if (shA !== null) {
					buyQuotes.push(makeBuyQuote(tokenA, 0, pxA, shA));
					usedA += shA;
					remUsdc = Math.max(0, remUsdc - shA * pxA);
				}
			}
			if (bidBT > 0 && effectiveCapShares - unmB >= minOrderShares) {
				const pxB = fromTicks(bidBT, scale);
				const shB = fitOrderSize(
					Math.min(config.sizeShares, effectiveCapShares - unmB, remUsdc / pxB),
					pxB,
					minOrderShares,
					minOrderUsdc,
				);
				if (shB !== null) {
					buyQuotes.push(makeBuyQuote(tokenB, 0, pxB, shB));
					usedB += shB;
					remUsdc = Math.max(0, remUsdc - shB * pxB);
				}
			}

			// Active bounded stepped dip-averaging ladder in first 2/3 calm chop
			const allowChopLadder =
				anchorSource === "macro_p_hat" &&
				cfg.chopLadderEnabled &&
				cfg.maxSteps >= 1 &&
				noiseVelOk &&
				regimeSig.shockProb < cfg.shockFreezeProb * 0.6;
			if (allowChopLadder) {
				const stepSpacingT = Math.max(
					1,
					Math.round((cfg.stepSpacingCents / 100) * scale),
				);
				const addSteps = (
					isA: boolean,
					baseBidT: number,
					tok: MarketMakerTokenFacts,
					sideUnm: number,
					alreadyUsed: number,
				) => {
					if (baseBidT <= 0) return;
					const isHeavy =
						(isA && heldSide === "A") || (!isA && heldSide === "B");
					const velAgainstHeavy =
						velDiv !== null && (isA ? velDiv < -0.3 : velDiv > 0.3);
					if (
						isHeavy &&
						(stopHeavyAdd ||
							unrealizedLossUsd >= 0.5 * cfg.maxMarketLossUsd - EPS ||
							velAgainstHeavy)
					) {
						return;
					}
					let remCap = Math.max(0, effectiveCapShares - sideUnm - alreadyUsed);
					for (let k = 1; k <= cfg.maxSteps; k++) {
						const lvT = baseBidT - k * stepSpacingT;
						if (lvT <= 0 || remCap < minOrderShares) break;
						const px = fromTicks(lvT, scale);
						const want = Math.round(config.sizeShares * cfg.stepSizeMult ** k);
						const sh = fitOrderSize(
							Math.min(want, remCap, remUsdc / px),
							px,
							minOrderShares,
							minOrderUsdc,
						);
						if (sh === null) break;
						buyQuotes.push(makeBuyQuote(tok, k, px, sh));
						remCap -= sh;
						remUsdc = Math.max(0, remUsdc - sh * px);
						heavyStepCount += 1;
					}
				};
				addSteps(true, bidAT, tokenA, unmA, usedA);
				addSteps(false, bidBT, tokenB, unmB, usedB);
			}

			const lightTokId = heldSide === "A" ? tokenB.tokenId : tokenA.tokenId;
			const mergePlaced =
				heldSide !== "balanced" &&
				buyQuotes.some((q) => q.tokenId === lightTokId && q.level === 0);
			if (
				!mergePlaced &&
				anchorSource === "macro_p_hat" &&
				heldSide !== "balanced" &&
				vwapHeavy !== null
			) {
				const tpFloor = Math.max(
					heavyAnchor,
					vwapHeavy +
						(preferReboundSell
							? cfg.reboundSellEdgeCents
							: cfg.takeProfitCents) /
							100,
				);
				addAnchoredSell("anchored_take_profit", tpFloor);
			}
		}
	}

	const rec = reconcileWithQueueHold({
		ownOrders,
		buys: buyQuotes,
		sells: sellQuotes,
		tokenAId: tokenA.tokenId,
		topA: bookA,
		topB: bookB,
		pAnchorA,
		scale,
		queueHoldMinEdgeCents: cfg.queueHoldMinEdgeCents,
		heldSide,
		vwapHeavy,
		maxMergePairSum:
			heldSide !== "balanced" &&
			vwapHeavy !== null &&
			heavyAnchor < vwapHeavy - 0.03 - EPS
				? cfg.maxScratchPairSum
				: cfg.maxMergePairSum,
	});

	const bidA =
		buyQuotes.find((q) => q.tokenId === tokenA.tokenId)?.limitPrice ?? null;
	const bidB =
		buyQuotes.find((q) => q.tokenId === tokenB.tokenId)?.limitPrice ?? null;
	const status: RegimeBandPlan["status"] =
		buyQuotes.length > 0 || sellQuotes.length > 0 ? "quoted" : "refused";

	return {
		plan: {
			status,
			reason,
			detail,
			quotes: buyQuotes,
			intents: rec.buyIntents,
			sellIntents: rec.sellIntents,
			takes: [],
			cancels: rec.cancels,
			diagnostics: emptyDiag({
				anchorSource,
				regime: regimeSig.regime,
				pAnchorA,
				pMicroA,
				sigmaLogit,
				tau,
				pinGamma,
				effectiveCapShares,
				reservationLogitA: asQuotes.reservationLogitA,
				halfSpreadLogit: asQuotes.halfSpreadLogit,
				bidA,
				bidB,
				unmatchedShares: [unmA, unmB],
				heavyStepCount,
				vwapHeavy,
				unrealizedLossUsd,
				queueHeldOrderIds: rec.queueHeldOrderIds,
				...(hedgeCapBound ? { hedgeCapBound: true } : {}),
				...(hedgeLotsUnknown ? { hedgeLotsUnknown: true } : {}),
			}),
		},
		nextState,
	};
}

/** Return owned orders whose cancel reason fired under the Layer 3 controller. */
export function staleOwnedRegimeBandOrders(
	input: RegimeBandInput,
	config: RegimeBandConfig,
	prevState: RegimeBandState = EMPTY_REGIME_BAND_STATE,
): readonly RegimeBandCancel[] {
	return planRegimeBandMaker(input, config, prevState).plan.cancels;
}
