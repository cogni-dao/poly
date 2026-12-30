// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/v3-intelligent`
 * Purpose: Pure opt-in `engineVersion: "v3"` continuous intelligent market-maker
 *   planner for `poly.market-maker.two-sided` (`task.1791071405`, `ABSENT_IS_OLD`).
 *   Lives OUTSIDE `planner/` so `market-maker/planner/*.ts` and
 *   `rewards-overlay.ts` stay 0 bytes changed and both `MARKET_MAKER_PLANNER_DIGEST`
 *   and `MARKET_MAKER_REWARDS_PLANNER_DIGEST` stay byte-identical.
 * Scope: Pure. Zero I/O, zero clocks, zero randomness. Composes exported
 *   primitives from `./planner/plan` and `./rewards-overlay`.
 * Invariants:
 *   - ABSENT_IS_OLD — called strictly when `config.engineVersion === "v3"`;
 *     split/join delegates verbatim when `externalFair === undefined` and no
 *     owned order specifies `side`.
 *   - UNKNOWN_REFUSES — missing, malformed, or stale `externalFair` cancels all
 *     resting orders via `planV3Intelligent` (`external_fair_missing` /
 *     `external_fair_stale`).
 *   - UNKNOWN_IS_NOT_STALE — `staleOwnedV3Bids` returns `[]` on missing/stale
 *     `externalFair`, book, or metadata.
 *   - SAME_RULE_NO_CHURN — BUY uses `floor((p* - cQueue) * scale + EPS)` and
 *     SELL uses `ceil((p* + cQueue) * scale - EPS)` (`EPS = 1e-9`) so freshly
 *     emitted quotes never trigger `staleOwnedV3Bids`.
 *   - NEVER_CROSS — BUY `<= top.bid < top.ask`; SELL `>= top.ask > top.bid`.
 *   - NEVER_SHORT — post-only SELL unwind is capped at
 *     `min(uHeavy, held.shares, config.sizeShares)`. When `sellStrictTpCapGuard`
 *     is absent/false, pricing stays unanchored on entry basis (`ABSENT_IS_OLD`);
 *     when `true`, SELL requires FIFO `unmatchedHeavyBasis` and enforces pair-first
 *     hold, strict TP floor, adverse-freeze hold/cancel, and cumulative caps/cooldown.
 * Side-effects: none
 * Links: work/items/task.1791071405,
 *   https://poly.cognidao.org/knowledge/informed-volatility-mm-design,
 *   https://poly.cognidao.org/knowledge/quant-mm-research-canon
 * @public
 */

import {
	classifyPricingRegimeFromSnapshot,
	DEFAULT_PRICING_REGIME_CONFIG,
	isPricingRegimeToxic,
	type PricingRegimeSignal,
	type StreamingFeatureSnapshot,
} from "../../market-features";
import type { AlgorithmReasonClass } from "../contract";
import {
	type LogitOscillatorCycleConfig,
	type LogitOscillatorCycleReason,
	type LogitOscillatorFeatureSnapshot,
	planLogitOscillatorCycle,
	staleOwnedLogitOscillatorOrders,
} from "./logit-oscillator-cycle-maker";
import {
	ageIsFresh,
	isDepthCollapsePauseActive,
	isMarketMakerEarlyLive,
	MARKET_MAKER_BOOK_WINDOW_MS,
	MARKET_MAKER_NOT_STARTED_PERIODS,
	MARKET_MAKER_STALE_AFTER_MS,
	MARKET_MAKER_VENUE_MIN_ORDER_USDC,
	type MarketMakerBookTop,
	type MarketMakerConfig,
	type MarketMakerEngineVersion,
	type MarketMakerInput,
	type MarketMakerOwnOrder,
	type MarketMakerQuote,
	type MarketMakerReason,
	type MarketMakerTokenFacts,
	type MarketMakerTokenMetadata,
	type PairHeldSide,
	tickScale,
	toTicks,
	unmatchedHeavyBasis,
} from "./planner/plan";
import {
	joinMarketMakerRewardsInput,
	type MarketMakerRewardsFactsV2,
	type MarketMakerRewardsInput,
	type MarketMakerRewardsRunFactsV2,
	splitMarketMakerRewardsInput,
} from "./rewards-overlay";

const CAP_DUST_SHARES = 0.05;
const EPS = 1e-9;
const HEDGE_LOT_SUM_TOLERANCE = 1e-6;
const MICRO_FLOOR_EPS = 1e-9;
const TICK_EPS = 1e-6;
const SIGMA_B_MIN = 0.04;
const SIGMA_B_MAX = 0.6;
const LOGIT_PROB_MIN = 0.01;
const LOGIT_PROB_MAX = 0.99;

export const DEFAULT_V3_GAMMA = 0.5;
export const DEFAULT_V3_SKEW_MAX_LOGIT = 0.45;
export const DEFAULT_V3_MAX_FEED_AGE_MS = 1_000;
export const DEFAULT_V3_QUEUE_COST_CENTS = 0;
export const DEFAULT_V3_ADVERSE_FREEZE_CENTS = 0;
export const DEFAULT_V3_SELL_UNWIND_ENABLED = false;
export const DEFAULT_NET_EXPOSURE_CAP = false;
export const DEFAULT_SELL_STRICT_TP_CAP_GUARD = false;
export const DEFAULT_SELL_MIN_TP_CENTS = 2;
export const DEFAULT_POST_SELL_COOLDOWN_MS = 120_000;

export const MARKET_MAKER_V3_REASONS = [
	"external_fair_missing",
	"external_fair_stale",
	"feed_jump_cancel",
	"adverse_freeze",
	"regime_freeze",
	"post_sell_cooldown",
	"quoted_v3_normal",
	"sell_unwind_post_only",
] as const;

export type MarketMakerV3Reason = (typeof MARKET_MAKER_V3_REASONS)[number];
export type MarketMakerV3AllReason =
	| MarketMakerReason
	| MarketMakerV3Reason
	| LogitOscillatorCycleReason;

export const MARKET_MAKER_V3_REASON_CLASSES = Object.freeze({
	external_fair_missing: "failure",
	external_fair_stale: "failure",
	feed_jump_cancel: "acting",
	adverse_freeze: "expected_hold",
	regime_freeze: "expected_hold",
	post_sell_cooldown: "expected_hold",
	quoted_v3_normal: "acting",
	sell_unwind_post_only: "acting",
} as const satisfies Record<MarketMakerV3Reason, AlgorithmReasonClass>);

export type MarketMakerV3EngineVersion = MarketMakerEngineVersion | "v3";

export interface MarketMakerExternalFairFact {
	readonly pStar: number;
	readonly sigmaModel?: number | null | undefined;
	readonly observedAtMs: number;
	readonly sourceId: string;
}

export type MarketMakerV3OwnOrder = MarketMakerOwnOrder & {
	readonly side?: "BUY" | "SELL" | undefined;
};

export type MarketMakerV3Input = Omit<MarketMakerInput, "ownOrders"> & {
	readonly ownOrders: readonly MarketMakerV3OwnOrder[];
	readonly externalFair?: MarketMakerExternalFairFact | null | undefined;
	readonly endDateMs?: number | null | undefined;
	readonly features?:
		| Readonly<
				Record<
					string,
					StreamingFeatureSnapshot | LogitOscillatorFeatureSnapshot
				>
		  >
		| undefined;
	readonly retiredSellShares?: number | undefined;
	readonly retiredSellCostUsdc?: number | undefined;
	readonly lastSellAtMs?: number | null | undefined;
};

export type MarketMakerV3Config = Omit<MarketMakerConfig, "engineVersion"> &
	LogitOscillatorCycleConfig & {
		readonly engineVersion?: MarketMakerV3EngineVersion | undefined;
		readonly entryPhase?: "live" | "always_open_until_expiry" | undefined;
		readonly gamma?: number | undefined;
		readonly skewMaxLogit?: number | undefined;
		readonly maxFeedAgeMs?: number | undefined;
		readonly queueCostCents?: number | undefined;
		readonly adverseFreezeCents?: number | undefined;
		readonly sellUnwindEnabled?: boolean | undefined;
		readonly netExposureCap?: boolean | undefined;
		readonly regimeFreezeEnabled?: boolean | undefined;
		readonly sellStrictTpCapGuard?: boolean | undefined;
		readonly sellMinTpCents?: number | undefined;
		readonly postSellCooldownMs?: number | undefined;
	};

export interface MarketMakerV3SellQuote {
	readonly tokenId: string;
	readonly outcome: string;
	readonly level: number;
	readonly limitPrice: number;
	readonly shares: number;
	readonly sizeUsdc: number;
	readonly side: "SELL";
	readonly positionBranch: "v3_sell_unwind" | "oscillator_cycle_sell";
}

export interface MarketMakerV3Cancel {
	readonly orderId: string;
	readonly tokenId: string;
	readonly level: number;
	readonly reason: "replaced" | "stale_bid" | MarketMakerV3AllReason;
}

export interface MarketMakerV3Diagnostics {
	readonly pStarA: number | null;
	readonly pStarB: number | null;
	readonly sigmaB: number | null;
	readonly sigmaSource: "external_model" | "book_history" | "min_clamp" | null;
	readonly tau: number | null;
	readonly qNorm: number | null;
	readonly skewRaw: number | null;
	readonly skewClipped: number | null;
	readonly deltaLogit: number | null;
	readonly xResA: number | null;
	readonly xResB: number | null;
	readonly queueCapTicksA: number | null;
	readonly queueCapTicksB: number | null;
	readonly queueFloorAskTicks: number | null;
	readonly bidA: number | null;
	readonly bidB: number | null;
	readonly sellAsk: number | null;
	readonly sellTokenId: string | null;
	readonly unmatchedShares: readonly number[];
	readonly sizeShares: number | null;
	readonly heldCostUsdc: number | null;
	readonly plannedCostUsdc: number | null;
	readonly spreadTicks: readonly (number | null)[];
	readonly withheldTokenIds: readonly string[];
	readonly adverseFrozenTokenId: string | null;
	readonly adverseFreezeLotsUnknown?: true;
	readonly hedgeLotsUnknown?: true;
	readonly hedgeCapBound?: true;
	readonly matchedPairsShares?: number;
	readonly capBasisCostUsdc?: number;
	readonly matchedPairLockedLossUsd?: number;
	readonly netExposureLotsUnknown?: true;
	readonly sourceId: string | null;
	readonly externalFairAgeMs: number | null;
	readonly regimeSignal?: PricingRegimeSignal | null;
	readonly sellGuardReason?:
		| "adverse_freeze_hold"
		| "basis_unknown"
		| "pair_first_hold"
		| "tp_floor_exceeds_grid"
		| "strict_tp_sell"
		| "post_sell_cooldown"
		| null;
	readonly sellTpFloorPrice?: number | null;
	readonly retiredSellShares?: number;
	readonly retiredSellCostUsdc?: number;
	readonly postSellCooldownActive?: boolean;
}

export interface V3IntelligentPlan {
	readonly status: "quoted" | "refused" | "blocked";
	readonly reason: MarketMakerV3AllReason;
	readonly detail: string | null;
	readonly quotes: readonly MarketMakerQuote[];
	readonly intents: readonly MarketMakerQuote[];
	readonly sellIntents: readonly MarketMakerV3SellQuote[];
	readonly takes: readonly [];
	readonly cancels: readonly MarketMakerV3Cancel[];
	readonly diagnostics: MarketMakerV3Diagnostics;
}

export type MarketMakerV3FactsV2 = MarketMakerRewardsFactsV2 & {
	readonly externalFairFact?: {
		readonly pStar: number;
		readonly sourceId: string;
		readonly sigmaModel?: number | null;
	} | null;
	/** Present only when any ownOrder explicitly specifies `side`. */
	readonly ownOrderSides?: readonly ("BUY" | "SELL" | null)[];
	readonly retiredSellShares?: number;
	readonly retiredSellCostUsdc?: number;
};

export type MarketMakerV3RunFactsV2 = MarketMakerRewardsRunFactsV2 & {
	readonly externalFairObservedAtMs?: number;
	readonly features?: MarketMakerV3Input["features"];
	readonly lastSellAtMs?: number | null;
};

const EMPTY_V3_DIAGNOSTICS: MarketMakerV3Diagnostics = Object.freeze({
	pStarA: null,
	pStarB: null,
	sigmaB: null,
	sigmaSource: null,
	tau: null,
	qNorm: null,
	skewRaw: null,
	skewClipped: null,
	deltaLogit: null,
	xResA: null,
	xResB: null,
	queueCapTicksA: null,
	queueCapTicksB: null,
	queueFloorAskTicks: null,
	bidA: null,
	bidB: null,
	sellAsk: null,
	sellTokenId: null,
	unmatchedShares: [],
	sizeShares: null,
	heldCostUsdc: null,
	plannedCostUsdc: null,
	spreadTicks: [],
	withheldTokenIds: [],
	adverseFrozenTokenId: null,
	sourceId: null,
	externalFairAgeMs: null,
});

function finitePositive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function clipProb(p: number): number {
	return clamp(p, LOGIT_PROB_MIN, LOGIT_PROB_MAX);
}

function logit(p: number): number {
	const clipped = clipProb(p);
	return Math.log(clipped / (1 - clipped));
}

function sigmoid(x: number): number {
	if (x >= 0) {
		const e = Math.exp(-x);
		return 1 / (1 + e);
	}
	const e = Math.exp(x);
	return e / (1 + e);
}

function fromTicks(ticks: number, scale: number): number {
	const decimals = Math.max(0, Math.ceil(Math.log10(scale)));
	return Number((ticks / scale).toFixed(decimals));
}

function roundUsdc(value: number): number {
	return Number(value.toFixed(6));
}

function compareOrderId(a: { orderId: string }, b: { orderId: string }) {
	return a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0;
}

function compareTokenId(a: { tokenId: string }, b: { tokenId: string }) {
	return a.tokenId < b.tokenId ? -1 : a.tokenId > b.tokenId ? 1 : 0;
}

function cancelAll(
	ownOrders: readonly MarketMakerV3OwnOrder[],
	reason: MarketMakerV3AllReason | "stale_bid",
): MarketMakerV3Cancel[] {
	return ownOrders
		.slice()
		.filter(
			(order) =>
				typeof order?.orderId === "string" &&
				typeof order?.tokenId === "string" &&
				typeof order?.level === "number" &&
				Number.isFinite(order.level),
		)
		.sort(compareOrderId)
		.map((order) => ({
			orderId: order.orderId,
			tokenId: order.tokenId,
			level: order.level,
			reason,
		}));
}

function blockedPlan(
	ownOrders: readonly MarketMakerV3OwnOrder[],
	reason: MarketMakerV3AllReason,
	detail: string,
	diagnostics: MarketMakerV3Diagnostics = EMPTY_V3_DIAGNOSTICS,
): V3IntelligentPlan {
	return {
		status: "blocked",
		reason,
		detail,
		quotes: [],
		intents: [],
		sellIntents: [],
		takes: [],
		cancels: cancelAll(ownOrders, reason),
		diagnostics,
	};
}

function refusedPlan(
	ownOrders: readonly MarketMakerV3OwnOrder[],
	reason: MarketMakerV3AllReason,
	detail: string,
	diagnostics: MarketMakerV3Diagnostics = EMPTY_V3_DIAGNOSTICS,
): V3IntelligentPlan {
	return {
		status: "refused",
		reason,
		detail,
		quotes: [],
		intents: [],
		sellIntents: [],
		takes: [],
		cancels: cancelAll(ownOrders, reason),
		diagnostics,
	};
}

function validOwnOrders(ownOrders: readonly MarketMakerV3OwnOrder[]): boolean {
	return ownOrders.every(
		(order) =>
			order !== null &&
			typeof order === "object" &&
			typeof order.orderId === "string" &&
			order.orderId.length > 0 &&
			typeof order.tokenId === "string" &&
			order.tokenId.length > 0 &&
			Number.isInteger(order.level) &&
			order.level >= 0 &&
			finitePositive(order.limitPrice) &&
			order.limitPrice < 1 &&
			finitePositive(order.shares) &&
			(order.side === undefined ||
				order.side === "BUY" ||
				order.side === "SELL"),
	);
}

function validV3Config(config: MarketMakerV3Config): boolean {
	if (
		!finitePositive(config.pairSum) ||
		config.pairSum >= 2 ||
		config.levels !== 1 ||
		!finitePositive(config.sizeShares) ||
		!finitePositive(config.maxSpreadCents) ||
		!finitePositive(config.inventoryCapShares) ||
		!finitePositive(config.marketCapUsd)
	) {
		return false;
	}
	if (
		config.gamma !== undefined &&
		(!Number.isFinite(config.gamma) || config.gamma < 0.05 || config.gamma > 2)
	) {
		return false;
	}
	if (
		config.skewMaxLogit !== undefined &&
		(!Number.isFinite(config.skewMaxLogit) ||
			config.skewMaxLogit < 0.1 ||
			config.skewMaxLogit > 0.8)
	) {
		return false;
	}
	if (
		config.maxFeedAgeMs !== undefined &&
		(!Number.isInteger(config.maxFeedAgeMs) ||
			config.maxFeedAgeMs < 100 ||
			config.maxFeedAgeMs > 5_000)
	) {
		return false;
	}
	if (
		config.queueCostCents !== undefined &&
		(!Number.isFinite(config.queueCostCents) ||
			config.queueCostCents < 0 ||
			config.queueCostCents > 10)
	) {
		return false;
	}
	if (
		config.adverseFreezeCents !== undefined &&
		(!Number.isFinite(config.adverseFreezeCents) ||
			config.adverseFreezeCents < 0 ||
			config.adverseFreezeCents > 50)
	) {
		return false;
	}
	if (
		config.sellUnwindEnabled !== undefined &&
		typeof config.sellUnwindEnabled !== "boolean"
	) {
		return false;
	}
	if (
		config.netExposureCap !== undefined &&
		typeof config.netExposureCap !== "boolean"
	) {
		return false;
	}
	if (
		config.regimeFreezeEnabled !== undefined &&
		typeof config.regimeFreezeEnabled !== "boolean"
	) {
		return false;
	}
	if (
		config.regimeFreezeEnabled !== undefined &&
		config.cycleMode === "logit_oscillator"
	) {
		return false;
	}
	if (
		config.sellStrictTpCapGuard !== undefined &&
		typeof config.sellStrictTpCapGuard !== "boolean"
	) {
		return false;
	}
	if (
		config.sellMinTpCents !== undefined &&
		(!Number.isFinite(config.sellMinTpCents) ||
			config.sellMinTpCents < 0 ||
			config.sellMinTpCents > 50)
	) {
		return false;
	}
	if (
		config.postSellCooldownMs !== undefined &&
		(!Number.isInteger(config.postSellCooldownMs) ||
			config.postSellCooldownMs < 0 ||
			config.postSellCooldownMs > 600_000)
	) {
		return false;
	}
	if (
		config.cycleMode === "logit_oscillator" &&
		(config.sellStrictTpCapGuard !== undefined ||
			config.sellMinTpCents !== undefined ||
			config.postSellCooldownMs !== undefined)
	) {
		return false;
	}
	if (
		config.minFairPrice !== undefined &&
		(!Number.isFinite(config.minFairPrice) ||
			config.minFairPrice <= 0 ||
			config.minFairPrice >= 1)
	) {
		return false;
	}
	if (
		config.maxFairPrice !== undefined &&
		(!Number.isFinite(config.maxFairPrice) ||
			config.maxFairPrice <= 0 ||
			config.maxFairPrice >= 1)
	) {
		return false;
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

/**
 * IEEE-754-safe micro-USDC floor for post-only SELL `size_usdc`
 * (`task.1791071408`): clamps to `maxShares`, recovers exact ticks like
 * `5 * 0.57 === 2.8499999999999996`, and pulls back if floored notional would
 * exceed `maxShares + EPS`.
 */
export function flooredSellSizeUsdc(
	sellShares: number,
	limitPrice: number,
	maxShares: number,
): number {
	const cappedShares = Math.min(sellShares, maxShares);
	if (
		!Number.isFinite(cappedShares) ||
		!Number.isFinite(limitPrice) ||
		!(cappedShares > 0) ||
		!(limitPrice > 0)
	) {
		return 0;
	}
	const rawMicro = cappedShares * limitPrice * 1e6;
	if (!Number.isFinite(rawMicro)) return 0;
	const microEps = Math.max(
		MICRO_FLOOR_EPS,
		Math.abs(rawMicro) * Number.EPSILON * 16,
	);
	let micro = Math.floor(rawMicro + microEps);
	while (micro > 0 && micro / 1e6 / limitPrice > maxShares + EPS) {
		const next = micro - 1;
		if (next === micro) return 0;
		micro = next;
	}
	return micro > 0 ? micro / 1e6 : 0;
}

export interface NetExposureCapBasis {
	readonly capBasisCostUsdc: number;
	readonly matchedPairsShares: number;
	readonly matchedPairLockedLossUsd: number;
	readonly lotsUnknown: boolean;
}

function hasValidFifoLots(held: PairHeldSide): boolean {
	if (held.shares <= EPS) return true;
	const lots = held.lots;
	if (lots === undefined || lots.length === 0) return false;
	let totalShares = 0;
	for (const lot of lots) {
		if (!finitePositive(lot.shares) || !finiteNonNegative(lot.costUsdc)) {
			return false;
		}
		totalShares += lot.shares;
	}
	return (
		Math.abs(totalShares - held.shares) <= HEDGE_LOT_SUM_TOLERANCE * held.shares
	);
}

function splitFifoMatchedCost(
	lots: readonly { readonly shares: number; readonly costUsdc: number }[],
	matched: number,
): { readonly matchedCostUsdc: number; readonly unmatchedCostUsdc: number } {
	let remaining = matched;
	let matchedCostUsdc = 0;
	let unmatchedCostUsdc = 0;
	for (const lot of lots) {
		if (remaining <= 0) {
			unmatchedCostUsdc += lot.costUsdc;
			continue;
		}
		const take = Math.min(lot.shares, remaining);
		if (take >= lot.shares) {
			matchedCostUsdc += lot.costUsdc;
		} else {
			const frac = take / lot.shares;
			matchedCostUsdc += lot.costUsdc * frac;
			unmatchedCostUsdc += lot.costUsdc * (1 - frac);
		}
		remaining -= take;
	}
	return { matchedCostUsdc, unmatchedCostUsdc };
}

/**
 * Decouple FIFO-matched pairs from `marketCapUsd` (`task.1791071408`):
 * consumes oldest `min(heldA, heldB)` shares on both legs, charging only
 * locked loss `max(0, matchedPairsCostUsdc - matched)` plus remaining newest
 * unmatched cost. Fails closed to gross `heldCostUsdc` on missing/corrupt lots
 * (`UNKNOWN_REFUSES`).
 */
export function computeNetExposureCapBasis(
	heldA: PairHeldSide,
	heldB: PairHeldSide,
): NetExposureCapBasis {
	const grossCostUsdc = roundUsdc(heldA.costUsdc + heldB.costUsdc);
	const matched = Math.min(heldA.shares, heldB.shares);
	if (matched <= CAP_DUST_SHARES) {
		return {
			capBasisCostUsdc: grossCostUsdc,
			matchedPairsShares: 0,
			matchedPairLockedLossUsd: 0,
			lotsUnknown: false,
		};
	}
	if (!hasValidFifoLots(heldA) || !hasValidFifoLots(heldB)) {
		return {
			capBasisCostUsdc: grossCostUsdc,
			matchedPairsShares: 0,
			matchedPairLockedLossUsd: 0,
			lotsUnknown: true,
		};
	}
	const splitA = splitFifoMatchedCost(heldA.lots ?? [], matched);
	const splitB = splitFifoMatchedCost(heldB.lots ?? [], matched);
	const matchedPairsCostUsdc = roundUsdc(
		splitA.matchedCostUsdc + splitB.matchedCostUsdc,
	);
	const matchedPairLockedLossUsd = Math.max(
		0,
		roundUsdc(matchedPairsCostUsdc - matched),
	);
	const capBasisCostUsdc = roundUsdc(
		splitA.unmatchedCostUsdc +
			splitB.unmatchedCostUsdc +
			matchedPairLockedLossUsd,
	);
	return {
		capBasisCostUsdc,
		matchedPairsShares: Number(matched.toFixed(8)),
		matchedPairLockedLossUsd,
		lotsUnknown: false,
	};
}

function sumHoldings(input: MarketMakerV3Input, tokenId: string): PairHeldSide {
	const rows = (input.account?.holdings ?? []).filter(
		(holding) =>
			holding.tokenId === tokenId &&
			finiteNonNegative(holding.shares) &&
			finiteNonNegative(holding.costUsdc),
	);
	const withLots =
		rows.length > 0 && rows.every((holding) => holding.lots !== undefined);
	return {
		shares: rows.reduce((sum, holding) => sum + holding.shares, 0),
		costUsdc: rows.reduce((sum, holding) => sum + holding.costUsdc, 0),
		...(withLots
			? { lots: rows.flatMap((holding) => holding.lots ?? []) }
			: {}),
	};
}

function computeSigmaB(
	tokenA: MarketMakerTokenFacts,
	externalFair: MarketMakerExternalFairFact,
	nowMs: number,
): {
	readonly sigmaB: number;
	readonly sigmaSource: "external_model" | "book_history" | "min_clamp";
} {
	if (
		externalFair.sigmaModel !== undefined &&
		externalFair.sigmaModel !== null &&
		externalFair.sigmaModel > 0
	) {
		return {
			sigmaB: clamp(externalFair.sigmaModel, SIGMA_B_MIN, SIGMA_B_MAX),
			sigmaSource: "external_model",
		};
	}
	const cutoffMs = nowMs - MARKET_MAKER_BOOK_WINDOW_MS;
	const frames = (tokenA.bookHistory ?? [])
		.filter(
			(frame) =>
				Number.isFinite(frame.observedAtMs) &&
				frame.observedAtMs <= nowMs &&
				frame.observedAtMs >= cutoffMs &&
				Number.isFinite(frame.bestBid) &&
				Number.isFinite(frame.bestAsk) &&
				frame.bestBid > 0 &&
				frame.bestBid < frame.bestAsk &&
				frame.bestAsk < 1,
		)
		.slice()
		.sort((a, b) => a.observedAtMs - b.observedAtMs);
	if (frames.length >= 2) {
		let sumSq = 0;
		for (let i = 1; i < frames.length; i++) {
			const prev = frames[i - 1];
			const cur = frames[i];
			if (!prev || !cur) continue;
			const prevMid = (prev.bestBid + prev.bestAsk) / 2;
			const curMid = (cur.bestBid + cur.bestAsk) / 2;
			const diff = logit(curMid) - logit(prevMid);
			sumSq += diff * diff;
		}
		const rms = Math.sqrt(sumSq / (frames.length - 1));
		return {
			sigmaB: clamp(rms, SIGMA_B_MIN, SIGMA_B_MAX),
			sigmaSource: "book_history",
		};
	}
	return { sigmaB: SIGMA_B_MIN, sigmaSource: "min_clamp" };
}

function validExternalFair(
	fair: MarketMakerExternalFairFact | null | undefined,
):
	| { ok: true; value: MarketMakerExternalFairFact }
	| {
			ok: false;
			reason: "external_fair_missing" | "invalid_input";
			detail: string;
	  } {
	if (fair === undefined || fair === null) {
		return {
			ok: false,
			reason: "external_fair_missing",
			detail: "external_fair",
		};
	}
	if (typeof fair.sourceId !== "string" || fair.sourceId.trim().length === 0) {
		return {
			ok: false,
			reason: "external_fair_missing",
			detail: "external_fair_source_id",
		};
	}
	if (
		typeof fair.pStar !== "number" ||
		!Number.isFinite(fair.pStar) ||
		fair.pStar <= 0 ||
		fair.pStar >= 1
	) {
		return {
			ok: false,
			reason: "external_fair_missing",
			detail: "external_fair_pstar",
		};
	}
	if (
		fair.sigmaModel !== undefined &&
		fair.sigmaModel !== null &&
		(typeof fair.sigmaModel !== "number" ||
			!Number.isFinite(fair.sigmaModel) ||
			fair.sigmaModel < 0)
	) {
		return {
			ok: false,
			reason: "invalid_input",
			detail: "external_fair_sigma_model",
		};
	}
	return { ok: true, value: fair };
}

function isFullStreamingFeatureSnapshot(
	value: unknown,
): value is StreamingFeatureSnapshot {
	return (
		value !== null &&
		typeof value === "object" &&
		"sampleCount" in value &&
		"cusumUp" in value &&
		"cusumDown" in value
	);
}

interface RegimeFreezeEvaluation {
	readonly frozen: boolean;
	readonly detail: string | null;
	readonly signal: PricingRegimeSignal | null;
}

function evaluateV3RegimeFreeze(
	tokens: readonly [MarketMakerTokenFacts, MarketMakerTokenFacts],
	features: MarketMakerV3Input["features"],
	nowMs: number,
	externalFair: MarketMakerExternalFairFact | null,
): RegimeFreezeEvaluation {
	const [tokenA, tokenB] = tokens;
	const entries: ReadonlyArray<readonly [string, number]> = [
		[tokenA.tokenId, 0],
		[tokenB.tokenId, 1],
	];
	let fallbackSignal: PricingRegimeSignal | null = null;
	for (const [tokenId, idx] of entries) {
		const raw = features?.[tokenId];
		if (!isFullStreamingFeatureSnapshot(raw)) {
			return {
				frozen: true,
				detail: "streaming_features_missing",
				signal: fallbackSignal,
			};
		}
		if (
			raw.observedAtMs === null ||
			!ageIsFresh(
				raw.observedAtMs,
				nowMs,
				DEFAULT_PRICING_REGIME_CONFIG.snapshotMaxAgeMs,
			)
		) {
			return {
				frozen: true,
				detail: "streaming_features_stale",
				signal: fallbackSignal,
			};
		}
		const legFair =
			externalFair !== null
				? {
						pHat: idx === 0 ? externalFair.pStar : 1 - externalFair.pStar,
						sigmaModel: externalFair.sigmaModel ?? 0,
						observedAtMs: externalFair.observedAtMs,
					}
				: null;
		const sig = classifyPricingRegimeFromSnapshot(raw, legFair);
		if (!sig.warmedUp) {
			return { frozen: true, detail: "regime_warming_up", signal: sig };
		}
		if (isPricingRegimeToxic(sig)) {
			return { frozen: true, detail: sig.regime, signal: sig };
		}
		if (fallbackSignal === null || sig.confidence < fallbackSignal.confidence) {
			fallbackSignal = sig;
		}
	}
	return { frozen: false, detail: null, signal: fallbackSignal };
}

function isAnyTokenRegimeToxicForStale(
	tokens: readonly [MarketMakerTokenFacts, MarketMakerTokenFacts],
	features: MarketMakerV3Input["features"],
	nowMs: number,
	externalFair: MarketMakerExternalFairFact | null,
): boolean {
	if (!features) return false;
	for (const idx of [0, 1] as const) {
		const token = tokens[idx];
		const raw = features[token.tokenId];
		if (!isFullStreamingFeatureSnapshot(raw)) continue;
		if (
			raw.observedAtMs === null ||
			!ageIsFresh(
				raw.observedAtMs,
				nowMs,
				DEFAULT_PRICING_REGIME_CONFIG.snapshotMaxAgeMs,
			)
		) {
			continue;
		}
		const legFair =
			externalFair !== null
				? {
						pHat: idx === 0 ? externalFair.pStar : 1 - externalFair.pStar,
						sigmaModel: externalFair.sigmaModel ?? 0,
						observedAtMs: externalFair.observedAtMs,
					}
				: null;
		const sig = classifyPricingRegimeFromSnapshot(raw, legFair);
		if (sig.warmedUp && isPricingRegimeToxic(sig)) {
			return true;
		}
	}
	return false;
}

/**
 * Moallemi–Yuan (2017) queue-value stale cancel check for `engineVersion: "v3"`.
 * Returns `[]` on missing/stale `externalFair`, book, or metadata
 * (`UNKNOWN_IS_NOT_STALE`).
 */
export function staleOwnedV3Bids(
	input: Pick<
		MarketMakerV3Input,
		"nowMs" | "tokens" | "ownOrders" | "externalFair"
	> &
		Partial<Pick<MarketMakerV3Input, "features" | "account">>,
	config: Pick<MarketMakerV3Config, "pairSum" | "maxSpreadCents"> &
		Partial<
			Pick<
				MarketMakerV3Config,
				| "maxFeedAgeMs"
				| "queueCostCents"
				| "cycleMode"
				| "driftFreezeLogit"
				| "jumpFreezeThreshold"
				| "regimeFreezeEnabled"
				| "maxHedgePairSum"
				| "hedgeCapBasis"
			>
		>,
): MarketMakerV3Cancel[] {
	if (config.cycleMode === "logit_oscillator") {
		return staleOwnedLogitOscillatorOrders(
			input,
			config as MarketMakerV3Config,
		);
	}
	if (input.ownOrders.length === 0 || input.tokens.length !== 2) return [];
	if (!Number.isFinite(input.nowMs)) return [];
	const [tokenA, tokenB] = input.tokens;
	if (!tokenA || !tokenB || tokenA.metadata === null) return [];
	const scale = tickScale(tokenA.metadata.tickSize);
	if (scale === null) return [];
	if (
		tokenB.metadata !== null &&
		tickScale(tokenB.metadata.tickSize) !== scale
	) {
		return [];
	}
	const fairCheck = validExternalFair(input.externalFair);
	if (!fairCheck.ok) return [];
	const maxFeedAgeMs = config.maxFeedAgeMs ?? DEFAULT_V3_MAX_FEED_AGE_MS;
	if (!ageIsFresh(fairCheck.value.observedAtMs, input.nowMs, maxFeedAgeMs)) {
		return [];
	}
	const tops: { bid: number; ask: number }[] = [];
	for (const token of [tokenA, tokenB]) {
		const book = token.book;
		if (
			book === null ||
			book.bestBid === null ||
			book.bestAsk === null ||
			!ageIsFresh(
				book.observedAtMs,
				input.nowMs,
				MARKET_MAKER_STALE_AFTER_MS.book,
			)
		) {
			return [];
		}
		const bid = toTicks(book.bestBid, scale);
		const ask = toTicks(book.bestAsk, scale);
		if (
			bid === null ||
			ask === null ||
			bid < 1 ||
			ask > scale - 1 ||
			bid >= ask
		) {
			return [];
		}
		tops.push({ bid, ask });
	}
	const [topA, topB] = tops as [
		{ bid: number; ask: number },
		{ bid: number; ask: number },
	];
	const pStarA = fairCheck.value.pStar;
	const pStarB = 1 - pStarA;
	const cQueue = (config.queueCostCents ?? DEFAULT_V3_QUEUE_COST_CENTS) / 100;

	const regimeToxic =
		config.regimeFreezeEnabled === true &&
		isAnyTokenRegimeToxicForStale(
			[tokenA, tokenB],
			input.features,
			input.nowMs,
			fairCheck.value,
		);
	let regimeFreezeLightTokenId: string | null = null;
	if (
		regimeToxic &&
		input.account !== undefined &&
		input.account !== null &&
		ageIsFresh(
			input.account.observedAtMs,
			input.nowMs,
			MARKET_MAKER_STALE_AFTER_MS.account,
		)
	) {
		const held: readonly [PairHeldSide, PairHeldSide] = [
			sumHoldings(input as MarketMakerV3Input, tokenA.tokenId),
			sumHoldings(input as MarketMakerV3Input, tokenB.tokenId),
		];
		const unmatched: readonly [number, number] = [
			Math.max(0, held[0].shares - held[1].shares),
			Math.max(0, held[1].shares - held[0].shares),
		];
		const heavyIdx: -1 | 0 | 1 =
			unmatched[0] > CAP_DUST_SHARES
				? 0
				: unmatched[1] > CAP_DUST_SHARES
					? 1
					: -1;
		if (heavyIdx !== -1) {
			const lightIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
			const needsLots =
				config.maxHedgePairSum !== undefined &&
				config.hedgeCapBasis === "unmatched";
			const lotsOk =
				!needsLots ||
				unmatchedHeavyBasis(held[heavyIdx], unmatched[heavyIdx]) !== null;
			if (lotsOk) {
				regimeFreezeLightTokenId =
					lightIdx === 0 ? tokenA.tokenId : tokenB.tokenId;
			}
		}
	}

	const cancels: MarketMakerV3Cancel[] = [];
	for (const order of input.ownOrders) {
		const isA = order.tokenId === tokenA.tokenId;
		if (!isA && order.tokenId !== tokenB.tokenId) continue;
		const top = isA ? topA : topB;
		const pStar = isA ? pStarA : pStarB;
		const side = order.side ?? "BUY";
		const orderTicks = toTicks(order.limitPrice, scale);
		if (
			orderTicks === null ||
			(side === "BUY" ? top.ask <= orderTicks : top.bid >= orderTicks)
		) {
			cancels.push({
				orderId: order.orderId,
				tokenId: order.tokenId,
				level: order.level,
				reason: "stale_bid",
			});
			continue;
		}
		const breached =
			side === "BUY"
				? pStar - order.limitPrice - cQueue < -EPS
				: order.limitPrice - pStar - cQueue < -EPS;
		if (breached) {
			cancels.push({
				orderId: order.orderId,
				tokenId: order.tokenId,
				level: order.level,
				reason: "feed_jump_cancel",
			});
			continue;
		}
		if (
			regimeToxic &&
			side === "BUY" &&
			order.tokenId !== regimeFreezeLightTokenId
		) {
			cancels.push({
				orderId: order.orderId,
				tokenId: order.tokenId,
				level: order.level,
				reason: "regime_freeze",
			});
		}
	}
	return cancels.sort(compareOrderId);
}

/** Pure continuous intelligent market-maker planner (`engineVersion: "v3"`). */
export function planV3Intelligent(
	input: MarketMakerV3Input,
	config: MarketMakerV3Config,
): V3IntelligentPlan {
	if (config.cycleMode === "logit_oscillator") {
		if (
			config.sellStrictTpCapGuard !== undefined ||
			config.sellMinTpCents !== undefined ||
			config.postSellCooldownMs !== undefined
		) {
			return blockedPlan(
				Array.isArray(input.ownOrders) ? input.ownOrders : [],
				"invalid_input",
				"config",
			);
		}
		return planLogitOscillatorCycle(input, config);
	}
	const ownOrders = Array.isArray(input.ownOrders) ? input.ownOrders : [];
	if (!validV3Config(config)) {
		return blockedPlan(ownOrders, "invalid_input", "config");
	}
	if (
		!Number.isFinite(input.nowMs) ||
		typeof input.conditionId !== "string" ||
		input.conditionId.length === 0 ||
		!Array.isArray(input.tokens) ||
		input.tokens.length !== 2 ||
		!Array.isArray(input.ownOrders) ||
		!validOwnOrders(input.ownOrders)
	) {
		return blockedPlan(ownOrders, "invalid_input", "shape");
	}
	const tokenA = input.tokens[0] as MarketMakerTokenFacts;
	const tokenB = input.tokens[1] as MarketMakerTokenFacts;
	if (!tokenA.tokenId || !tokenB.tokenId || tokenA.tokenId === tokenB.tokenId) {
		return blockedPlan(ownOrders, "invalid_input", "token_identity");
	}
	const nowMs = input.nowMs;
	const metadataFresh = (token: MarketMakerTokenFacts) =>
		token.metadata !== null &&
		ageIsFresh(
			token.metadata.observedAtMs,
			nowMs,
			MARKET_MAKER_STALE_AFTER_MS.metadata,
		);
	// Step 1: Structural metadata & tick grid validity.
	for (const token of input.tokens) {
		if (token.metadata === null) {
			return blockedPlan(ownOrders, "missing_facts", "metadata");
		}
		if (!metadataFresh(token)) {
			return blockedPlan(ownOrders, "stale_facts", "metadata");
		}
	}
	const metaA = tokenA.metadata as MarketMakerTokenMetadata;
	const metaB = tokenB.metadata as MarketMakerTokenMetadata;
	const scale = tickScale(metaA.tickSize);
	if (scale === null || tickScale(metaB.tickSize) !== scale) {
		return blockedPlan(ownOrders, "invalid_input", "tick_size");
	}
	if (
		!finitePositive(metaA.minOrderShares) ||
		!finitePositive(metaB.minOrderShares)
	) {
		return blockedPlan(ownOrders, "invalid_input", "min_order_shares");
	}

	// Step 2: `externalFair` presence & validity (`UNKNOWN_REFUSES`).
	const fairCheck = validExternalFair(input.externalFair);
	if (!fairCheck.ok) {
		return blockedPlan(ownOrders, fairCheck.reason, fairCheck.detail);
	}
	const externalFair = fairCheck.value;
	const pStarA = externalFair.pStar;
	const pStarB = 1 - pStarA;
	const maxFeedAgeMs = config.maxFeedAgeMs ?? DEFAULT_V3_MAX_FEED_AGE_MS;
	const externalFairAgeMs = Math.round(nowMs - externalFair.observedAtMs);

	// Step 3: `externalFair` freshness (`PAUSED`).
	if (!ageIsFresh(externalFair.observedAtMs, nowMs, maxFeedAgeMs)) {
		return blockedPlan(
			ownOrders,
			"external_fair_stale",
			`external_fair age_ms=${externalFairAgeMs} max_feed_age_ms=${maxFeedAgeMs}`,
			{
				...EMPTY_V3_DIAGNOSTICS,
				pStarA,
				pStarB,
				sourceId: externalFair.sourceId,
				externalFairAgeMs,
			},
		);
	}

	const baseFairDiag: MarketMakerV3Diagnostics = {
		...EMPTY_V3_DIAGNOSTICS,
		pStarA,
		pStarB,
		sourceId: externalFair.sourceId,
		externalFairAgeMs,
	};
	if (
		input.retiredSellShares !== undefined &&
		!finiteNonNegative(input.retiredSellShares)
	) {
		return blockedPlan(
			ownOrders,
			"invalid_input",
			"retired_sell_shares",
			baseFairDiag,
		);
	}
	if (
		input.retiredSellCostUsdc !== undefined &&
		!finiteNonNegative(input.retiredSellCostUsdc)
	) {
		return blockedPlan(
			ownOrders,
			"invalid_input",
			"retired_sell_cost_usdc",
			baseFairDiag,
		);
	}
	if (
		input.lastSellAtMs !== undefined &&
		input.lastSellAtMs !== null &&
		(!Number.isFinite(input.lastSellAtMs) || input.lastSellAtMs < 0)
	) {
		return blockedPlan(
			ownOrders,
			"invalid_input",
			"last_sell_at_ms",
			baseFairDiag,
		);
	}

	// Step 4: Account & foreign exposure.
	if (input.account === null) {
		return blockedPlan(ownOrders, "missing_facts", "account", baseFairDiag);
	}
	if (
		!ageIsFresh(
			input.account.observedAtMs,
			nowMs,
			MARKET_MAKER_STALE_AFTER_MS.account,
		)
	) {
		return blockedPlan(ownOrders, "stale_facts", "account", baseFairDiag);
	}
	if (
		!input.account.holdings.every(
			(holding) =>
				finiteNonNegative(holding.shares) &&
				finiteNonNegative(holding.costUsdc),
		)
	) {
		return blockedPlan(ownOrders, "invalid_input", "holdings", baseFairDiag);
	}
	if (input.account.foreignExposure.length > 0) {
		return refusedPlan(
			ownOrders,
			"other_algorithm_position",
			"foreign_exposure",
			baseFairDiag,
		);
	}

	// Step 5: Lifecycle gate (`LIVE_GAMES_ONLY` unless `always_open_until_expiry`).
	if (metaA.acceptingOrders === false || metaB.acceptingOrders === false) {
		return refusedPlan(
			ownOrders,
			"game_over",
			"not_accepting_orders",
			baseFairDiag,
		);
	}
	const gameFresh =
		input.game !== null &&
		ageIsFresh(
			input.game.observedAtMs,
			nowMs,
			MARKET_MAKER_STALE_AFTER_MS.game,
		);
	if (config.entryPhase === "always_open_until_expiry") {
		if (
			gameFresh &&
			(input.game?.ended === true || input.game?.lifecyclePhase === "terminal")
		) {
			return refusedPlan(ownOrders, "game_over", "game_ended", baseFairDiag);
		}
	} else {
		if (
			gameFresh &&
			(input.game?.ended === true || input.game?.lifecyclePhase === "terminal")
		) {
			return refusedPlan(ownOrders, "game_over", "game_ended", baseFairDiag);
		}
		if (input.game === null) {
			return blockedPlan(
				ownOrders,
				"missing_facts",
				"game_state",
				baseFairDiag,
			);
		}
		if (!gameFresh) {
			return blockedPlan(ownOrders, "stale_facts", "game_state", baseFairDiag);
		}
		const startedAtMs = input.game.startedAtMs;
		if (startedAtMs === null || !Number.isFinite(startedAtMs)) {
			return refusedPlan(ownOrders, "pre_game", "start_unknown", baseFairDiag);
		}
		const period = input.game.period?.trim().toUpperCase() ?? null;
		if (period !== null && MARKET_MAKER_NOT_STARTED_PERIODS.has(period)) {
			return refusedPlan(
				ownOrders,
				"pre_game",
				"period_not_started",
				baseFairDiag,
			);
		}
		if (
			startedAtMs > nowMs &&
			!isMarketMakerEarlyLive(
				period,
				input.game.endedConfirmed === true,
				input.game.lifecyclePhase,
			)
		) {
			return refusedPlan(ownOrders, "pre_game", "not_started", baseFairDiag);
		}
	}

	// Step 6: Books.
	const tops: { bid: number; ask: number }[] = [];
	for (const token of input.tokens) {
		const book = token.book as MarketMakerBookTop | null;
		if (book === null) {
			return blockedPlan(ownOrders, "missing_facts", "book", baseFairDiag);
		}
		if (
			!ageIsFresh(book.observedAtMs, nowMs, MARKET_MAKER_STALE_AFTER_MS.book)
		) {
			return blockedPlan(ownOrders, "stale_facts", "book", baseFairDiag);
		}
		if (book.bestBid === null || book.bestAsk === null) {
			return blockedPlan(
				ownOrders,
				"one_sided_book",
				token.tokenId,
				baseFairDiag,
			);
		}
		const bid = toTicks(book.bestBid, scale);
		const ask = toTicks(book.bestAsk, scale);
		if (bid === null || ask === null || bid < 1 || ask > scale - 1) {
			return blockedPlan(
				ownOrders,
				"invalid_input",
				"book_price",
				baseFairDiag,
			);
		}
		if (bid >= ask) {
			return blockedPlan(
				ownOrders,
				"crossed_book",
				token.tokenId,
				baseFairDiag,
			);
		}
		tops.push({ bid, ask });
	}
	const [topA, topB] = tops as [
		{ bid: number; ask: number },
		{ bid: number; ask: number },
	];
	const spreadTicks: readonly [number, number] = [
		topA.ask - topA.bid,
		topB.ask - topB.bid,
	];

	// Step 7: Dual-leg depth collapse pause (reused from planner/plan.ts).
	if (
		isDepthCollapsePauseActive(
			tokenA,
			tokenB,
			nowMs,
			config.depthCollapsePauseMs,
		)
	) {
		return refusedPlan(
			ownOrders,
			"depth_collapse_pause",
			"dual_bid_depth_collapse",
			{ ...baseFairDiag, spreadTicks },
		);
	}

	// Anchored Binary Logit-AS pricing.
	const gamma = config.gamma ?? DEFAULT_V3_GAMMA;
	const skewMaxLogit = config.skewMaxLogit ?? DEFAULT_V3_SKEW_MAX_LOGIT;
	const queueCostCents = config.queueCostCents ?? DEFAULT_V3_QUEUE_COST_CENTS;
	const adverseFreezeCents =
		config.adverseFreezeCents ?? DEFAULT_V3_ADVERSE_FREEZE_CENTS;
	const sellUnwindEnabled =
		config.sellUnwindEnabled ?? DEFAULT_V3_SELL_UNWIND_ENABLED;
	const netExposureCap = config.netExposureCap ?? DEFAULT_NET_EXPOSURE_CAP;
	const sellStrictTpCapGuard =
		config.sellStrictTpCapGuard ?? DEFAULT_SELL_STRICT_TP_CAP_GUARD;
	const sellMinTpCents = config.sellMinTpCents ?? DEFAULT_SELL_MIN_TP_CENTS;
	const postSellCooldownMs =
		config.postSellCooldownMs ?? DEFAULT_POST_SELL_COOLDOWN_MS;
	const retiredSellShares = sellStrictTpCapGuard
		? (input.retiredSellShares ?? 0)
		: 0;
	const retiredSellCostUsdc = sellStrictTpCapGuard
		? roundUsdc(input.retiredSellCostUsdc ?? 0)
		: 0;
	const lastSellAtMs =
		sellStrictTpCapGuard && input.lastSellAtMs !== undefined
			? input.lastSellAtMs
			: null;
	const inPostSellCooldown =
		sellStrictTpCapGuard &&
		postSellCooldownMs > 0 &&
		lastSellAtMs !== null &&
		nowMs - lastSellAtMs < postSellCooldownMs;
	const cQueue = queueCostCents / 100;

	const { sigmaB, sigmaSource } = computeSigmaB(tokenA, externalFair, nowMs);
	const held: readonly [PairHeldSide, PairHeldSide] = [
		sumHoldings(input, tokenA.tokenId),
		sumHoldings(input, tokenB.tokenId),
	];
	const heldCostUsdc = roundUsdc(held[0].costUsdc + held[1].costUsdc);
	const netExposureBasis = netExposureCap
		? computeNetExposureCapBasis(held[0], held[1])
		: null;
	const capBasisCostUsdc = netExposureBasis
		? netExposureBasis.capBasisCostUsdc
		: heldCostUsdc;
	const unmatched: readonly [number, number] = [
		Math.max(0, held[0].shares - held[1].shares),
		Math.max(0, held[1].shares - held[0].shares),
	];
	const heavyIdx: -1 | 0 | 1 =
		unmatched[0] > CAP_DUST_SHARES
			? 0
			: unmatched[1] > CAP_DUST_SHARES
				? 1
				: -1;
	const lightIdx: -1 | 0 | 1 = heavyIdx === -1 ? -1 : heavyIdx === 0 ? 1 : 0;
	const qNorm =
		(held[0].shares - held[1].shares) / Math.max(1, config.inventoryCapShares);

	// Dimensionless time-to-close urgency tau in [1.0, 2.0].
	const tau =
		input.endDateMs === undefined ||
		input.endDateMs === null ||
		!Number.isFinite(input.endDateMs) ||
		config.lookaheadMs === undefined ||
		!Number.isFinite(config.lookaheadMs) ||
		config.lookaheadMs <= 0
			? 1
			: 1 +
				clamp(
					1 - (input.endDateMs - nowMs) / Math.max(1, config.lookaheadMs),
					0,
					1,
				);

	const skewRaw = qNorm * gamma * sigmaB * sigmaB * tau;
	const skewClipped = clamp(skewRaw, -skewMaxLogit, skewMaxLogit);
	const xResA = logit(pStarA) - skewClipped;
	const xResB = -xResA;
	const hBase = Math.max(
		0.005,
		(1 - config.pairSum) / 2,
		(config.minHalfSpreadCents ?? 0) / 100,
	);
	const deltaLogit = Math.max(0.04, 4 * hBase) + 0.5 * gamma * sigmaB * sigmaB;

	// SAME_RULE_NO_CHURN: EPS (1e-9), strictly never TICK_EPS.
	const queueCapTicksA = Math.floor((pStarA - cQueue) * scale + EPS);
	const queueCapTicksB = Math.floor((pStarB - cQueue) * scale + EPS);
	const bidTicks: [number, number] = [
		Math.min(
			Math.floor(sigmoid(xResA - deltaLogit) * scale + TICK_EPS),
			topA.bid,
			queueCapTicksA,
		),
		Math.min(
			Math.floor(sigmoid(xResB - deltaLogit) * scale + TICK_EPS),
			topB.bid,
			queueCapTicksB,
		),
	];

	// PAIR_NEVER_ABOVE_PAIR_SUM
	const maxPairTicks = Math.floor(config.pairSum * scale + TICK_EPS);
	if (
		bidTicks[0] >= 1 &&
		bidTicks[1] >= 1 &&
		bidTicks[0] + bidTicks[1] > maxPairTicks
	) {
		const excess = bidTicks[0] + bidTicks[1] - maxPairTicks;
		const trimFirst: 0 | 1 = qNorm < 0 ? 1 : 0;
		const trimSecond: 0 | 1 = trimFirst === 0 ? 1 : 0;
		bidTicks[trimFirst] -= Math.ceil(excess / 2);
		bidTicks[trimSecond] -= Math.floor(excess / 2);
	}

	// Optional FIFO maxHedgePairSum cap on light leg.
	let hedgeLotsUnknown = false;
	let hedgeCapBound = false;
	const pStars: readonly [number, number] = [pStarA, pStarB];
	const tokens: readonly [MarketMakerTokenFacts, MarketMakerTokenFacts] = [
		tokenA,
		tokenB,
	];
	const metas: readonly [MarketMakerTokenMetadata, MarketMakerTokenMetadata] = [
		metaA,
		metaB,
	];
	if (
		heavyIdx !== -1 &&
		lightIdx !== -1 &&
		config.maxHedgePairSum !== undefined &&
		config.hedgeCapBasis === "unmatched"
	) {
		const basis = unmatchedHeavyBasis(held[heavyIdx], unmatched[heavyIdx]);
		if (basis === null) {
			hedgeLotsUnknown = true;
		} else {
			const hedgeCapTicks = Math.floor(
				(config.maxHedgePairSum - basis) * scale + TICK_EPS,
			);
			if (hedgeCapTicks < bidTicks[lightIdx]) {
				bidTicks[lightIdx] = hedgeCapTicks;
				hedgeCapBound = true;
			}
		}
	}

	// Pre-size eligibility guards (spread applies to opening legs only per §7).
	const withholdReasons: [
		MarketMakerV3AllReason | null,
		MarketMakerV3AllReason | null,
	] = [null, null];
	const isOpeningLeg = (idx: 0 | 1) => heavyIdx === -1 || idx === heavyIdx;
	for (const idx of [0, 1] as const) {
		const spreadCents = (spreadTicks[idx] * 100) / scale;
		if (bidTicks[idx] < 1) {
			withholdReasons[idx] =
				hedgeCapBound && idx === lightIdx ? "pair_too_dear" : "below_floor";
		} else if (isOpeningLeg(idx) && spreadCents > config.maxSpreadCents + EPS) {
			withholdReasons[idx] = "spread_too_wide";
		}
	}
	if (heavyIdx !== -1 && lightIdx !== -1 && hedgeLotsUnknown) {
		withholdReasons[lightIdx] = "pair_too_dear";
	}
	const extremeOdds =
		(config.minFairPrice !== undefined && pStarA < config.minFairPrice - EPS) ||
		(config.maxFairPrice !== undefined && pStarA > config.maxFairPrice + EPS);
	if (extremeOdds) {
		for (const idx of [0, 1] as const) {
			if (isOpeningLeg(idx) && withholdReasons[idx] === null) {
				withholdReasons[idx] = "extreme_odds";
			}
		}
	}

	// Step 4 (strategy): Passive cancel_heavy adverse-move freeze (zero taker fee).
	let adverseFrozenTokenId: string | null = null;
	let adverseFreezeLotsUnknown = false;
	if (adverseFreezeCents > 0 && heavyIdx !== -1) {
		const basis = unmatchedHeavyBasis(held[heavyIdx], unmatched[heavyIdx]);
		if (basis === null) {
			adverseFreezeLotsUnknown = true;
			adverseFrozenTokenId = tokens[heavyIdx].tokenId;
			withholdReasons[heavyIdx] = "adverse_freeze";
		} else if (pStars[heavyIdx] <= basis - adverseFreezeCents / 100 + EPS) {
			adverseFrozenTokenId = tokens[heavyIdx].tokenId;
			withholdReasons[heavyIdx] = "adverse_freeze";
		}
	}

	// Step 4b: Opt-in Layer 2 pricing-regime defensive freeze (task.1791071432).
	// Withholds opening legs on missing/stale/warming/toxic snapshots while
	// keeping FIFO-capped risk-reducing light-leg hedges and post-only SELL unwinds.
	const regimeEval: RegimeFreezeEvaluation | null =
		config.regimeFreezeEnabled === true
			? evaluateV3RegimeFreeze(tokens, input.features, nowMs, externalFair)
			: null;
	if (regimeEval?.frozen) {
		for (const idx of [0, 1] as const) {
			if (isOpeningLeg(idx) && withholdReasons[idx] === null) {
				withholdReasons[idx] = "regime_freeze";
			}
		}
	}

	// Sizing BEFORE inventoryCapShares / maxUnhedgedCostUsd / marketCapUsd (§7).
	const reqSharesFor = (idx: 0 | 1): number => {
		const price = fromTicks(bidTicks[idx], scale);
		const minOrderUsdc = Math.max(
			MARKET_MAKER_VENUE_MIN_ORDER_USDC,
			metas[idx].minOrderUsdc ?? 0,
		);
		return Math.max(config.sizeShares, Math.ceil(minOrderUsdc / price - EPS));
	};
	const reqShares: [number, number] = [0, 0];
	const eligibleBeforeCap: (0 | 1)[] = [];
	for (const idx of [0, 1] as const) {
		if (withholdReasons[idx] === null) {
			reqShares[idx] = reqSharesFor(idx);
			eligibleBeforeCap.push(idx);
		}
	}
	const commonLiftedShares =
		eligibleBeforeCap.length > 0
			? Math.max(...eligibleBeforeCap.map((idx) => reqShares[idx]))
			: config.sizeShares;

	// Check minOrderShares and inventoryCapShares using commonLiftedShares.
	for (const idx of [0, 1] as const) {
		if (
			withholdReasons[idx] === null &&
			commonLiftedShares < metas[idx].minOrderShares - EPS
		) {
			withholdReasons[idx] = "below_floor";
		}
	}
	if (heavyIdx === -1) {
		if (
			retiredSellShares + commonLiftedShares >
			config.inventoryCapShares + CAP_DUST_SHARES
		) {
			for (const idx of [0, 1] as const) {
				if (withholdReasons[idx] === null) {
					withholdReasons[idx] = "inventory_cap";
				}
			}
		}
	} else if (
		withholdReasons[heavyIdx] === null &&
		unmatched[heavyIdx] + retiredSellShares + commonLiftedShares >
			config.inventoryCapShares + CAP_DUST_SHARES
	) {
		withholdReasons[heavyIdx] = "inventory_cap";
	}

	// Check maxUnhedgedCostUsd on opening leg(s) using commonLiftedShares.
	if (config.maxUnhedgedCostUsd !== undefined) {
		const heldUnhedgedCostUsd =
			heavyIdx !== -1 && held[heavyIdx].shares > EPS
				? roundUsdc(
						unmatched[heavyIdx] *
							((config.hedgeCapBasis === "unmatched"
								? unmatchedHeavyBasis(held[heavyIdx], unmatched[heavyIdx])
								: null) ?? held[heavyIdx].costUsdc / held[heavyIdx].shares),
					)
				: 0;
		for (const idx of [0, 1] as const) {
			if (isOpeningLeg(idx) && withholdReasons[idx] === null) {
				const bidPrice = fromTicks(bidTicks[idx], scale);
				if (
					heldUnhedgedCostUsd +
						retiredSellCostUsdc +
						commonLiftedShares * bidPrice >
					config.maxUnhedgedCostUsd + EPS
				) {
					withholdReasons[idx] = "inventory_cap";
				}
			}
		}
	}

	// Check marketCapUsd: opening legs capped at marketCapUsd; light-leg hedge up to 2x.
	const openingEligible = ([0, 1] as const).filter(
		(idx) => isOpeningLeg(idx) && withholdReasons[idx] === null,
	);
	if (openingEligible.length > 0) {
		const openingCost = openingEligible.reduce<number>(
			(sum, idx) =>
				sum + roundUsdc(commonLiftedShares * fromTicks(bidTicks[idx], scale)),
			0,
		);
		const effectiveOpeningCapCostUsdc = sellStrictTpCapGuard
			? roundUsdc(capBasisCostUsdc + retiredSellCostUsdc)
			: capBasisCostUsdc;
		if (effectiveOpeningCapCostUsdc + openingCost > config.marketCapUsd + EPS) {
			for (const idx of openingEligible) {
				withholdReasons[idx] = "market_cap";
			}
		}
	}

	// Post-sell cooldown on opening legs (including flat state) after permanent caps.
	if (inPostSellCooldown) {
		for (const idx of [0, 1] as const) {
			if (isOpeningLeg(idx) && withholdReasons[idx] === null) {
				withholdReasons[idx] = "post_sell_cooldown";
			}
		}
	}

	// Step 5 (strategy): Opt-in continuous post-only Maker-SELL unwind.
	// Computed before the 2x marketCapUsd hedge check so BUY(heavyIdx) can be suppressed first.
	const desiredSellQuotes: MarketMakerV3SellQuote[] = [];
	let queueFloorAskTicks: number | null = null;
	let sellAsk: number | null = null;
	let sellTokenId: string | null = null;
	let sellGuardReason: MarketMakerV3Diagnostics["sellGuardReason"] = null;
	let sellTpFloorPrice: number | null = null;
	if (sellUnwindEnabled && heavyIdx !== -1) {
		let sellBlocked = false;
		let tpFloorTicks = 0;
		if (sellStrictTpCapGuard) {
			const oppIdx: 0 | 1 = heavyIdx === 0 ? 1 : 0;
			if (adverseFrozenTokenId === tokens[heavyIdx].tokenId) {
				sellGuardReason = "adverse_freeze_hold";
				sellBlocked = true;
			} else {
				const heavyEntryBasis = unmatchedHeavyBasis(
					held[heavyIdx],
					unmatched[heavyIdx],
				);
				if (
					heavyEntryBasis === null ||
					!Number.isFinite(heavyEntryBasis) ||
					heavyEntryBasis <= 0
				) {
					sellGuardReason = "basis_unknown";
					sellBlocked = true;
				} else {
					const lightLegBestBid = fromTicks(
						(tops[oppIdx] as { bid: number; ask: number }).bid,
						scale,
					);
					if (lightLegBestBid + heavyEntryBasis <= config.pairSum + EPS) {
						sellGuardReason = "pair_first_hold";
						sellBlocked = true;
					} else {
						const tpFloorPrice = heavyEntryBasis + sellMinTpCents / 100;
						sellTpFloorPrice = Number(tpFloorPrice.toFixed(6));
						tpFloorTicks = Math.ceil(tpFloorPrice * scale - EPS);
					}
				}
			}
		}
		if (!sellBlocked) {
			const heavyRes = heavyIdx === 0 ? xResA : xResB;
			const heavyPStar = pStars[heavyIdx];
			const rawAsk = sigmoid(heavyRes + deltaLogit);
			queueFloorAskTicks = Math.ceil((heavyPStar + cQueue) * scale - EPS);
			const askTicks = Math.max(
				(tops[heavyIdx] as { bid: number; ask: number }).ask,
				Math.ceil(rawAsk * scale - TICK_EPS),
				queueFloorAskTicks,
				tpFloorTicks,
			);
			if (sellStrictTpCapGuard && askTicks > scale - 1) {
				sellGuardReason = "tp_floor_exceeds_grid";
			} else {
				const reservedOtherSellShares = input.ownOrders.reduce(
					(sum, order) =>
						order.tokenId === tokens[heavyIdx].tokenId &&
						order.side === "SELL" &&
						order.level !== 0
							? sum + order.shares
							: sum,
					0,
				);
				const maxSellShares = Math.max(
					0,
					held[heavyIdx].shares - reservedOtherSellShares,
				);
				const sellShares = Math.min(
					unmatched[heavyIdx],
					maxSellShares,
					config.sizeShares,
				);
				if (
					askTicks <= scale - 1 &&
					sellShares > CAP_DUST_SHARES &&
					sellShares >= metas[heavyIdx].minOrderShares - EPS
				) {
					const limitPrice = fromTicks(askTicks, scale);
					const sizeUsdc = flooredSellSizeUsdc(
						sellShares,
						limitPrice,
						maxSellShares,
					);
					if (
						sizeUsdc > 0 &&
						sizeUsdc / limitPrice >= metas[heavyIdx].minOrderShares - 1e-6
					) {
						sellAsk = limitPrice;
						sellTokenId = tokens[heavyIdx].tokenId;
						if (sellStrictTpCapGuard) {
							sellGuardReason = "strict_tp_sell";
						}
						desiredSellQuotes.push({
							tokenId: tokens[heavyIdx].tokenId,
							outcome: tokens[heavyIdx].outcome,
							level: 0,
							limitPrice,
							shares: Number((sizeUsdc / limitPrice).toFixed(8)),
							sizeUsdc,
							side: "SELL",
							positionBranch: "v3_sell_unwind",
						});
					}
				}
			}
		}
	}
	if (sellStrictTpCapGuard && sellGuardReason === null && inPostSellCooldown) {
		sellGuardReason = "post_sell_cooldown";
	}

	// Determine final BUY size (common when 2 legs survive, own reqShares when 1 leg survives).
	// Option 1 (0B DB migration): suppress BUY(heavyIdx) whenever SELL(heavyIdx) is emitted so
	// at most one open order rests per tokenId; leave withholdReasons untouched.
	let buyEligible = ([0, 1] as const).filter(
		(idx) =>
			withholdReasons[idx] === null &&
			!(desiredSellQuotes.length > 0 && idx === heavyIdx),
	);
	let finalBuyShares =
		buyEligible.length > 0
			? Math.max(...buyEligible.map((idx) => reqShares[idx]))
			: config.sizeShares;
	if (heavyIdx !== -1 && lightIdx !== -1 && buyEligible.includes(lightIdx)) {
		const plannedBuyCost = buyEligible.reduce<number>(
			(sum, idx) =>
				sum + roundUsdc(finalBuyShares * fromTicks(bidTicks[idx], scale)),
			0,
		);
		if (capBasisCostUsdc + plannedBuyCost > 2 * config.marketCapUsd + EPS) {
			withholdReasons[lightIdx] = "market_cap";
			buyEligible = buyEligible.filter((idx) => idx !== lightIdx);
			finalBuyShares =
				buyEligible.length > 0
					? Math.max(...buyEligible.map((idx) => reqShares[idx]))
					: config.sizeShares;
		}
	}

	const desiredBuyQuotes: MarketMakerQuote[] = buyEligible
		.map((idx) => {
			const limitPrice = fromTicks(bidTicks[idx], scale);
			return {
				tokenId: tokens[idx].tokenId,
				outcome: tokens[idx].outcome,
				level: 0,
				limitPrice,
				shares: finalBuyShares,
				sizeUsdc: roundUsdc(finalBuyShares * limitPrice),
			};
		})
		.sort(compareTokenId);

	// Reconcile resting owned orders against desired BUY and SELL slots.
	const staleByOrderId = new Map(
		staleOwnedV3Bids(input, config).map((cancel) => [
			cancel.orderId,
			cancel.reason,
		]),
	);
	const desiredBySlot = new Map<
		string,
		{
			readonly limitPrice: number;
			readonly shares: number;
			readonly side: "BUY" | "SELL";
		}
	>();
	for (const quote of desiredBuyQuotes) {
		desiredBySlot.set(`${quote.tokenId}:BUY:${quote.level}`, {
			limitPrice: quote.limitPrice,
			shares: quote.shares,
			side: "BUY",
		});
	}
	for (const sell of desiredSellQuotes) {
		desiredBySlot.set(`${sell.tokenId}:SELL:${sell.level}`, {
			limitPrice: sell.limitPrice,
			shares: sell.shares,
			side: "SELL",
		});
	}

	const keptSlots = new Set<string>();
	const cancels: MarketMakerV3Cancel[] = [];
	const sortedOrders = input.ownOrders.slice().sort(compareOrderId);
	for (const order of sortedOrders) {
		const side = order.side ?? "BUY";
		const slotKey = `${order.tokenId}:${side}:${order.level}`;
		const desired = desiredBySlot.get(slotKey);
		const staleReason = staleByOrderId.get(order.orderId);
		if (staleReason !== undefined) {
			cancels.push({
				orderId: order.orderId,
				tokenId: order.tokenId,
				level: order.level,
				reason: staleReason,
			});
			continue;
		}
		if (
			adverseFrozenTokenId !== null &&
			order.tokenId === adverseFrozenTokenId &&
			(side === "BUY" || sellStrictTpCapGuard)
		) {
			cancels.push({
				orderId: order.orderId,
				tokenId: order.tokenId,
				level: order.level,
				reason: "adverse_freeze",
			});
			continue;
		}
		if (desired !== undefined) {
			const orderTicks = toTicks(order.limitPrice, scale);
			const desiredTicks = toTicks(desired.limitPrice, scale);
			const shareTol =
				desired.side === "SELL"
					? Math.max(EPS, 1.5e-6 / desired.limitPrice)
					: EPS;
			if (
				orderTicks !== null &&
				desiredTicks !== null &&
				orderTicks === desiredTicks &&
				Math.abs(order.shares - desired.shares) <= shareTol
			) {
				keptSlots.add(slotKey);
				continue;
			}
			cancels.push({
				orderId: order.orderId,
				tokenId: order.tokenId,
				level: order.level,
				reason: "replaced",
			});
			continue;
		}
		const idx =
			order.tokenId === tokenA.tokenId
				? 0
				: order.tokenId === tokenB.tokenId
					? 1
					: -1;
		const withholdReason =
			side === "BUY" && idx !== -1 ? withholdReasons[idx] : null;
		cancels.push({
			orderId: order.orderId,
			tokenId: order.tokenId,
			level: order.level,
			reason: withholdReason ?? "replaced",
		});
	}

	const intents = desiredBuyQuotes.filter(
		(quote) => !keptSlots.has(`${quote.tokenId}:BUY:${quote.level}`),
	);
	const sellIntents = desiredSellQuotes.filter(
		(sell) => !keptSlots.has(`${sell.tokenId}:SELL:${sell.level}`),
	);
	const plannedCostUsdc = roundUsdc(
		desiredBuyQuotes.reduce((sum, quote) => sum + quote.sizeUsdc, 0),
	);
	const withheldTokenIds = ([0, 1] as const)
		.filter((idx) => withholdReasons[idx] !== null)
		.map((idx) => tokens[idx].tokenId);

	const diagnostics: MarketMakerV3Diagnostics = {
		pStarA,
		pStarB,
		sigmaB,
		sigmaSource,
		tau,
		qNorm,
		skewRaw,
		skewClipped,
		deltaLogit,
		xResA,
		xResB,
		queueCapTicksA,
		queueCapTicksB,
		queueFloorAskTicks,
		bidA: bidTicks[0] >= 1 ? fromTicks(bidTicks[0], scale) : null,
		bidB: bidTicks[1] >= 1 ? fromTicks(bidTicks[1], scale) : null,
		sellAsk,
		sellTokenId,
		unmatchedShares: unmatched,
		sizeShares: desiredBuyQuotes.length > 0 ? finalBuyShares : null,
		heldCostUsdc,
		plannedCostUsdc,
		spreadTicks,
		withheldTokenIds,
		adverseFrozenTokenId,
		...(adverseFreezeLotsUnknown
			? { adverseFreezeLotsUnknown: true as const }
			: {}),
		...(hedgeLotsUnknown ? { hedgeLotsUnknown: true as const } : {}),
		...(hedgeCapBound ? { hedgeCapBound: true as const } : {}),
		...(netExposureBasis !== null
			? {
					matchedPairsShares: netExposureBasis.matchedPairsShares,
					capBasisCostUsdc: netExposureBasis.capBasisCostUsdc,
					matchedPairLockedLossUsd: netExposureBasis.matchedPairLockedLossUsd,
					...(netExposureBasis.lotsUnknown
						? { netExposureLotsUnknown: true as const }
						: {}),
				}
			: {}),
		sourceId: externalFair.sourceId,
		externalFairAgeMs,
		...(regimeEval !== null ? { regimeSignal: regimeEval.signal } : {}),
		...(sellStrictTpCapGuard
			? {
					sellGuardReason,
					sellTpFloorPrice,
					retiredSellShares,
					retiredSellCostUsdc,
					postSellCooldownActive: inPostSellCooldown,
				}
			: {}),
	};

	if (desiredBuyQuotes.length === 0 && desiredSellQuotes.length === 0) {
		const reason: MarketMakerV3AllReason =
			adverseFrozenTokenId !== null
				? "adverse_freeze"
				: (withholdReasons[0] ?? withholdReasons[1] ?? "below_floor");
		const detail =
			reason === "regime_freeze" && regimeEval?.detail
				? regimeEval.detail
				: reason;
		return {
			status: "refused",
			reason,
			detail,
			quotes: [],
			intents: [],
			sellIntents: [],
			takes: [],
			cancels,
			diagnostics,
		};
	}

	const reason: MarketMakerV3AllReason =
		desiredBuyQuotes.length === 0 && desiredSellQuotes.length > 0
			? "sell_unwind_post_only"
			: adverseFrozenTokenId !== null
				? "adverse_freeze"
				: regimeEval?.frozen
					? "regime_freeze"
					: withholdReasons[0] === "inventory_cap" ||
							withholdReasons[1] === "inventory_cap"
						? "inventory_cap"
						: withholdReasons[0] === "post_sell_cooldown" ||
								withholdReasons[1] === "post_sell_cooldown"
							? "post_sell_cooldown"
							: "quoted_v3_normal";

	return {
		status: "quoted",
		reason,
		detail: null,
		quotes: desiredBuyQuotes,
		intents,
		sellIntents,
		takes: [],
		cancels,
		diagnostics,
	};
}

/**
 * Wrapper split preserving `rewards-overlay.ts` and `planner/input-split.ts`
 * byte-for-byte when `externalFair` is undefined and no order specifies `side`.
 */
export function splitMarketMakerV3Input(
	input: MarketMakerV3Input &
		Pick<
			MarketMakerRewardsInput,
			"rewards" | "externalSignals" | "streamingFeatures"
		>,
): {
	readonly facts: MarketMakerV3FactsV2;
	readonly runFacts: MarketMakerV3RunFactsV2;
} {
	const externalFair = input.externalFair;
	const hasExternalFair = externalFair !== undefined;
	const hasFeatures = input.features !== undefined;
	const hasRetiredSellShares = input.retiredSellShares !== undefined;
	const hasRetiredSellCostUsdc = input.retiredSellCostUsdc !== undefined;
	const hasLastSellAtMs = input.lastSellAtMs !== undefined;
	const hasAnySide = input.ownOrders.some((order) => order.side !== undefined);
	const strippedInput: MarketMakerRewardsInput = hasAnySide
		? {
				...input,
				ownOrders: input.ownOrders.map(({ side: _side, ...rest }) => rest),
			}
		: input;
	const base = splitMarketMakerRewardsInput(strippedInput);
	if (
		!hasExternalFair &&
		!hasAnySide &&
		!hasFeatures &&
		!hasRetiredSellShares &&
		!hasRetiredSellCostUsdc &&
		!hasLastSellAtMs
	) {
		return base;
	}
	const facts: MarketMakerV3FactsV2 = {
		...base.facts,
		...(hasExternalFair
			? {
					externalFairFact:
						externalFair === null
							? null
							: {
									pStar: externalFair.pStar,
									sourceId: externalFair.sourceId,
									...(externalFair.sigmaModel !== undefined
										? { sigmaModel: externalFair.sigmaModel }
										: {}),
								},
				}
			: {}),
		...(hasAnySide
			? {
					ownOrderSides: input.ownOrders.map((order) => order.side ?? null),
				}
			: {}),
		...(hasRetiredSellShares
			? { retiredSellShares: input.retiredSellShares }
			: {}),
		...(hasRetiredSellCostUsdc
			? { retiredSellCostUsdc: input.retiredSellCostUsdc }
			: {}),
	};
	const runFacts: MarketMakerV3RunFactsV2 = {
		...base.runFacts,
		...(externalFair !== undefined && externalFair !== null
			? { externalFairObservedAtMs: externalFair.observedAtMs }
			: {}),
		...(hasFeatures ? { features: input.features } : {}),
		...(hasLastSellAtMs ? { lastSellAtMs: input.lastSellAtMs } : {}),
	};
	return { facts, runFacts };
}

/** Exact inverse of `splitMarketMakerV3Input` (`JOIN_INVERTS_SPLIT`). */
export function joinMarketMakerV3Input(
	facts: MarketMakerV3FactsV2,
	runFacts: MarketMakerV3RunFactsV2,
): MarketMakerV3Input &
	Pick<
		MarketMakerRewardsInput,
		"rewards" | "externalSignals" | "streamingFeatures"
	> {
	const {
		externalFairFact,
		ownOrderSides,
		retiredSellShares,
		retiredSellCostUsdc,
		...baseFacts
	} = facts;
	const { externalFairObservedAtMs, features, lastSellAtMs, ...baseRunFacts } =
		runFacts;
	const base = joinMarketMakerRewardsInput(baseFacts, baseRunFacts);
	if (
		ownOrderSides !== undefined &&
		ownOrderSides.length !== base.ownOrders.length
	) {
		throw new Error("market-maker v3 order side facts do not align with facts");
	}
	const ownOrders: readonly MarketMakerV3OwnOrder[] =
		ownOrderSides === undefined
			? base.ownOrders
			: base.ownOrders.map((order, index) => {
					const side = ownOrderSides[index];
					return side !== null && side !== undefined
						? { ...order, side }
						: { ...order };
				});
	const externalFair: MarketMakerExternalFairFact | null | undefined =
		externalFairFact === undefined
			? undefined
			: externalFairFact === null
				? null
				: {
						pStar: externalFairFact.pStar,
						sourceId: externalFairFact.sourceId,
						...(externalFairFact.sigmaModel !== undefined
							? { sigmaModel: externalFairFact.sigmaModel }
							: {}),
						observedAtMs: externalFairObservedAtMs ?? Number.NaN,
					};
	return {
		...base,
		ownOrders,
		...(externalFair !== undefined ? { externalFair } : {}),
		...(features !== undefined ? { features } : {}),
		...(retiredSellShares !== undefined ? { retiredSellShares } : {}),
		...(retiredSellCostUsdc !== undefined ? { retiredSellCostUsdc } : {}),
		...(lastSellAtMs !== undefined ? { lastSellAtMs } : {}),
	};
}
