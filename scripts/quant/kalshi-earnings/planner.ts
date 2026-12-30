// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/kalshi-earnings/planner.ts
 * Purpose: Pure zero-I/O passive NO-maker algorithm planner for Kalshi earnings mention markets following poly-algorithm-contract.
 * Scope: Component #1 (Algorithm Planner) only. Performs zero I/O, zero clocks, zero randomness, zero guard-limit definitions, zero external dependencies.
 * Invariants:
 *   - ONE_STATE_MACHINE — single deterministic priority cascade returning bounded reason codes.
 *   - UNKNOWN_REFUSES — missing, stale, or incoherent book/clock/shield facts emit blocked and cancel owned orders.
 *   - NEVER_CROSS — BUY NO limit prices stay strictly <= bestNoAsk - tickSize; SELL NO flatten quotes stay strictly >= bestNoBid + tickSize.
 *   - SCALE_PARITY — exact integer tick arithmetic works identically at tickSize 0.01 (scale=100) and 0.001 (scale=1000).
 *   - BOUNDED_LOSS_FIRST — worst-case BUY NO outlay (shares * limitPrice) never exceeds min(config.wordCapUsd, guardEffectiveWordCapUsd).
 * Side-effects: none.
 * Links: https://poly.cognidao.org/work/items/spike.5037, https://poly.cognidao.org/knowledge/poly-algorithm-contract, https://poly.cognidao.org/knowledge/poly-algorithm-design-axioms
 * @internal
 */

import {
	type AlgorithmReasonClass,
	type CanonicalEarningsCancellation,
	type CanonicalEarningsDecision,
	type CanonicalEarningsOrder,
	EARNINGS_ALGORITHM_ID,
	type EarningsAlgorithmDefinition,
	hasExactKeys,
	isFiniteNumber,
	isNonEmptyString,
	isPlainObject,
	type ParseResult,
} from "./contract";
import { computeMentionFairValue } from "./fair-value";

const TICK_EPS = 1e-9;

export const PASSIVE_NO_MENTION_REASONS = [
	"invalid_input",
	"stale_or_missing_fact",
	"guard_halted",
	"shield_edgar_filing_cancel",
	"shield_call_imminent_cancel",
	"flatten_exit_posted",
	"toxic_flow_freeze",
	"no_price_out_of_band",
	"no_edge_or_thin_book",
	"holding_existing_quote",
	"quoted_passive_no_bid",
] as const;

export type PassiveNoMentionReason =
	(typeof PASSIVE_NO_MENTION_REASONS)[number];

export const PASSIVE_NO_MENTION_REASON_CLASSES = Object.freeze({
	invalid_input: "failure",
	stale_or_missing_fact: "failure",
	guard_halted: "expected_hold",
	shield_edgar_filing_cancel: "acting",
	shield_call_imminent_cancel: "acting",
	flatten_exit_posted: "acting",
	toxic_flow_freeze: "expected_hold",
	no_price_out_of_band: "expected_hold",
	no_edge_or_thin_book: "expected_hold",
	holding_existing_quote: "expected_hold",
	quoted_passive_no_bid: "acting",
} as const satisfies Record<PassiveNoMentionReason, AlgorithmReasonClass>);

export interface PassiveNoMentionConfig {
	readonly wordCapUsd: number;
	readonly minNoEdgeCents: number;
	readonly maxSpreadCents: number;
	readonly minBookDepthShares: number;
	readonly maxBookAgeMs: number;
	readonly maxShieldAgeMs: number;
	readonly preCallCancelHours: number;
	readonly entryWindowMaxHours: number;
	readonly exitMode: "hold_to_settlement" | "flatten_pre_call";
	readonly flattenBeforeCallHours: number;
	readonly quoteMode:
		| "join_best_no_bid"
		| "improve_one_tick"
		| "fair_minus_margin";
	readonly fairMarginCents: number;
	readonly peerWeight: number;
	readonly structuralYesBiasLogit: number;
	readonly toxicYesFlowShares: number;
	readonly toxicMidJumpCents: number;
	readonly tickSize: 0.01 | 0.001;
	readonly minNoBidPrice?: number;
	readonly maxNoBidPrice?: number;
}

export interface OwnMentionOrder {
	readonly orderId: string;
	readonly side: "BUY" | "SELL";
	readonly limitPrice: number;
	readonly shares: number;
}

export interface MentionBookSnapshot {
	readonly bestNoBid: number;
	readonly bestNoAsk: number;
	readonly bestYesBidSize: number;
	readonly bestNoBidSize: number;
	readonly visibleNoBidDepthShares: number;
}

export interface PeerEstimateSnapshot {
	readonly normalizedWord: string;
	readonly windowDays: number;
	readonly peerSampleCount: number;
	readonly peerHitCount: number;
	readonly shrunkPeerRateYes: number;
	readonly globalPriorRateYes: number;
	readonly priorCompanySampleCount: number;
	readonly priorCompanyMentioned: boolean | null;
}

export interface PassiveNoMentionInput {
	readonly ticker: string;
	readonly eventTicker: string;
	readonly symbol: string;
	readonly word: string;
	readonly callStartMs: number | null;
	readonly guardStatus: "allow" | "halt";
	readonly guardEffectiveWordCapUsd: number;
	readonly edgarFilingTriggered: boolean;
	readonly heldNoShares: number;
	readonly ownOrders: readonly OwnMentionOrder[];
	readonly peerEstimate: PeerEstimateSnapshot | null;
	readonly recentYesTakerShares: number;
	readonly recentYesMidJumpCents: number;
	// Run facts separated by splitInput/joinInput so input_snapshot_id hashes stable decision facts.
	readonly nowMs: number;
	readonly book: MentionBookSnapshot | null;
	readonly bookObservedAtMs: number | null;
	readonly shieldObservedAtMs: number | null;
}

const CONFIG_KEYS = [
	"wordCapUsd",
	"minNoEdgeCents",
	"maxSpreadCents",
	"minBookDepthShares",
	"maxBookAgeMs",
	"maxShieldAgeMs",
	"preCallCancelHours",
	"entryWindowMaxHours",
	"exitMode",
	"flattenBeforeCallHours",
	"quoteMode",
	"fairMarginCents",
	"peerWeight",
	"structuralYesBiasLogit",
	"toxicYesFlowShares",
	"toxicMidJumpCents",
	"tickSize",
	"minNoBidPrice",
	"maxNoBidPrice",
] as const;

const INPUT_KEYS = [
	"ticker",
	"eventTicker",
	"symbol",
	"word",
	"callStartMs",
	"guardStatus",
	"guardEffectiveWordCapUsd",
	"edgarFilingTriggered",
	"heldNoShares",
	"ownOrders",
	"peerEstimate",
	"recentYesTakerShares",
	"recentYesMidJumpCents",
	"nowMs",
	"book",
	"bookObservedAtMs",
	"shieldObservedAtMs",
] as const;

const OWN_ORDER_KEYS = ["orderId", "side", "limitPrice", "shares"] as const;
const BOOK_KEYS = [
	"bestNoBid",
	"bestNoAsk",
	"bestYesBidSize",
	"bestNoBidSize",
	"visibleNoBidDepthShares",
] as const;
const PEER_KEYS = [
	"normalizedWord",
	"windowDays",
	"peerSampleCount",
	"peerHitCount",
	"shrunkPeerRateYes",
	"globalPriorRateYes",
	"priorCompanySampleCount",
	"priorCompanyMentioned",
] as const;

function inRange(v: unknown, min: number, max: number): v is number {
	return isFiniteNumber(v) && v >= min && v <= max;
}

function inOpen01(v: unknown): v is number {
	return isFiniteNumber(v) && v > 0 && v < 1;
}

export function parsePassiveNoMentionConfig(
	value: unknown,
): ParseResult<PassiveNoMentionConfig> {
	if (!isPlainObject(value) || !hasExactKeys(value, CONFIG_KEYS)) {
		return { success: false };
	}
	const {
		wordCapUsd,
		minNoEdgeCents,
		maxSpreadCents,
		minBookDepthShares,
		maxBookAgeMs,
		maxShieldAgeMs,
		preCallCancelHours,
		entryWindowMaxHours,
		exitMode,
		flattenBeforeCallHours,
		quoteMode,
		fairMarginCents,
		peerWeight,
		structuralYesBiasLogit,
		toxicYesFlowShares,
		toxicMidJumpCents,
		tickSize,
		minNoBidPrice,
		maxNoBidPrice,
	} = value;
	if (
		!inRange(wordCapUsd, Number.MIN_VALUE, 10_000) ||
		!inRange(minNoEdgeCents, 0, 40) ||
		!inRange(maxSpreadCents, Number.MIN_VALUE, 50) ||
		!inRange(minBookDepthShares, 0, 10_000) ||
		typeof maxBookAgeMs !== "number" ||
		!Number.isInteger(maxBookAgeMs) ||
		maxBookAgeMs < 1_000 ||
		maxBookAgeMs > 86_400_000 ||
		typeof maxShieldAgeMs !== "number" ||
		!Number.isInteger(maxShieldAgeMs) ||
		maxShieldAgeMs < 1_000 ||
		maxShieldAgeMs > 86_400_000 ||
		!inRange(preCallCancelHours, 0, 48) ||
		!inRange(entryWindowMaxHours, Number.MIN_VALUE, 1_000) ||
		(exitMode !== "hold_to_settlement" && exitMode !== "flatten_pre_call") ||
		!inRange(flattenBeforeCallHours, 0, 48) ||
		(quoteMode !== "join_best_no_bid" &&
			quoteMode !== "improve_one_tick" &&
			quoteMode !== "fair_minus_margin") ||
		!inRange(fairMarginCents, 0, 40) ||
		!inRange(peerWeight, 0, 0.6) ||
		!inRange(structuralYesBiasLogit, -0.5, 0.5) ||
		!inRange(toxicYesFlowShares, Number.MIN_VALUE, 100_000) ||
		!inRange(toxicMidJumpCents, Number.MIN_VALUE, 50) ||
		(tickSize !== 0.01 && tickSize !== 0.001) ||
		(minNoBidPrice !== undefined && !inRange(minNoBidPrice, 0, 0.95)) ||
		(maxNoBidPrice !== undefined && !inRange(maxNoBidPrice, 0.05, 1))
	) {
		return { success: false };
	}
	if ((minNoBidPrice ?? 0) >= (maxNoBidPrice ?? 1)) {
		return { success: false };
	}
	if (preCallCancelHours >= entryWindowMaxHours) {
		return { success: false };
	}
	if (
		exitMode === "flatten_pre_call" &&
		flattenBeforeCallHours < preCallCancelHours
	) {
		return { success: false };
	}
	return {
		success: true,
		data: {
			wordCapUsd,
			minNoEdgeCents,
			maxSpreadCents,
			minBookDepthShares,
			maxBookAgeMs,
			maxShieldAgeMs,
			preCallCancelHours,
			entryWindowMaxHours,
			exitMode,
			flattenBeforeCallHours,
			quoteMode,
			fairMarginCents,
			peerWeight,
			structuralYesBiasLogit,
			toxicYesFlowShares,
			toxicMidJumpCents,
			tickSize,
			...(minNoBidPrice !== undefined ? { minNoBidPrice } : {}),
			...(maxNoBidPrice !== undefined ? { maxNoBidPrice } : {}),
		},
	};
}

function parseOwnOrder(value: unknown): OwnMentionOrder | null {
	if (!isPlainObject(value) || !hasExactKeys(value, OWN_ORDER_KEYS)) {
		return null;
	}
	if (
		!isNonEmptyString(value.orderId) ||
		(value.side !== "BUY" && value.side !== "SELL") ||
		!inOpen01(value.limitPrice) ||
		!isFiniteNumber(value.shares) ||
		value.shares <= 0
	) {
		return null;
	}
	return {
		orderId: value.orderId,
		side: value.side,
		limitPrice: value.limitPrice,
		shares: value.shares,
	};
}

function parseBookSnapshot(value: unknown): MentionBookSnapshot | null {
	if (!isPlainObject(value) || !hasExactKeys(value, BOOK_KEYS)) {
		return null;
	}
	if (
		!inOpen01(value.bestNoBid) ||
		!inOpen01(value.bestNoAsk) ||
		!isFiniteNumber(value.bestYesBidSize) ||
		value.bestYesBidSize < 0 ||
		!isFiniteNumber(value.bestNoBidSize) ||
		value.bestNoBidSize < 0 ||
		!isFiniteNumber(value.visibleNoBidDepthShares) ||
		value.visibleNoBidDepthShares < 0
	) {
		return null;
	}
	return {
		bestNoBid: value.bestNoBid,
		bestNoAsk: value.bestNoAsk,
		bestYesBidSize: value.bestYesBidSize,
		bestNoBidSize: value.bestNoBidSize,
		visibleNoBidDepthShares: value.visibleNoBidDepthShares,
	};
}

function parsePeerEstimate(value: unknown): PeerEstimateSnapshot | null {
	if (!isPlainObject(value) || !hasExactKeys(value, PEER_KEYS)) {
		return null;
	}
	if (
		!isNonEmptyString(value.normalizedWord) ||
		typeof value.windowDays !== "number" ||
		!Number.isInteger(value.windowDays) ||
		value.windowDays <= 0 ||
		typeof value.peerSampleCount !== "number" ||
		!Number.isInteger(value.peerSampleCount) ||
		value.peerSampleCount < 0 ||
		typeof value.peerHitCount !== "number" ||
		!Number.isInteger(value.peerHitCount) ||
		value.peerHitCount < 0 ||
		!inOpen01(value.shrunkPeerRateYes) ||
		!inOpen01(value.globalPriorRateYes) ||
		typeof value.priorCompanySampleCount !== "number" ||
		!Number.isInteger(value.priorCompanySampleCount) ||
		value.priorCompanySampleCount < 0 ||
		(value.priorCompanyMentioned !== null &&
			typeof value.priorCompanyMentioned !== "boolean")
	) {
		return null;
	}
	return {
		normalizedWord: value.normalizedWord,
		windowDays: value.windowDays,
		peerSampleCount: value.peerSampleCount,
		peerHitCount: value.peerHitCount,
		shrunkPeerRateYes: value.shrunkPeerRateYes,
		globalPriorRateYes: value.globalPriorRateYes,
		priorCompanySampleCount: value.priorCompanySampleCount,
		priorCompanyMentioned: value.priorCompanyMentioned,
	};
}

export function parsePassiveNoMentionInput(
	value: unknown,
): ParseResult<PassiveNoMentionInput> {
	if (!isPlainObject(value) || !hasExactKeys(value, INPUT_KEYS)) {
		return { success: false };
	}
	if (
		!isNonEmptyString(value.ticker) ||
		!isNonEmptyString(value.eventTicker) ||
		!isNonEmptyString(value.symbol) ||
		!isNonEmptyString(value.word) ||
		(value.callStartMs !== null && !isFiniteNumber(value.callStartMs)) ||
		(value.guardStatus !== "allow" && value.guardStatus !== "halt") ||
		!isFiniteNumber(value.guardEffectiveWordCapUsd) ||
		value.guardEffectiveWordCapUsd < 0 ||
		typeof value.edgarFilingTriggered !== "boolean" ||
		!isFiniteNumber(value.heldNoShares) ||
		value.heldNoShares < 0 ||
		!Array.isArray(value.ownOrders) ||
		!isFiniteNumber(value.recentYesTakerShares) ||
		value.recentYesTakerShares < 0 ||
		!isFiniteNumber(value.recentYesMidJumpCents) ||
		value.recentYesMidJumpCents < 0 ||
		!isFiniteNumber(value.nowMs) ||
		(value.bookObservedAtMs !== null &&
			!isFiniteNumber(value.bookObservedAtMs)) ||
		(value.shieldObservedAtMs !== null &&
			!isFiniteNumber(value.shieldObservedAtMs))
	) {
		return { success: false };
	}
	const ownOrders: OwnMentionOrder[] = [];
	for (const rawOrd of value.ownOrders) {
		const parsedOrd = parseOwnOrder(rawOrd);
		if (!parsedOrd) return { success: false };
		ownOrders.push(parsedOrd);
	}
	let peerEstimate: PeerEstimateSnapshot | null = null;
	if (value.peerEstimate !== null) {
		peerEstimate = parsePeerEstimate(value.peerEstimate);
		if (!peerEstimate) return { success: false };
	}
	let book: MentionBookSnapshot | null = null;
	if (value.book !== null) {
		book = parseBookSnapshot(value.book);
		if (!book) return { success: false };
	}
	return {
		success: true,
		data: {
			ticker: value.ticker,
			eventTicker: value.eventTicker,
			symbol: value.symbol,
			word: value.word,
			callStartMs: value.callStartMs,
			guardStatus: value.guardStatus,
			guardEffectiveWordCapUsd: value.guardEffectiveWordCapUsd,
			edgarFilingTriggered: value.edgarFilingTriggered,
			heldNoShares: value.heldNoShares,
			ownOrders,
			peerEstimate,
			recentYesTakerShares: value.recentYesTakerShares,
			recentYesMidJumpCents: value.recentYesMidJumpCents,
			nowMs: value.nowMs,
			book,
			bookObservedAtMs: value.bookObservedAtMs,
			shieldObservedAtMs: value.shieldObservedAtMs,
		},
	};
}

export interface PassiveNoDecisionFacts {
	readonly ticker: string;
	readonly eventTicker: string;
	readonly symbol: string;
	readonly word: string;
	readonly callStartMs: number | null;
	readonly guardStatus: "allow" | "halt";
	readonly guardEffectiveWordCapUsd: number;
	readonly edgarFilingTriggered: boolean;
	readonly heldNoShares: number;
	readonly ownOrders: readonly OwnMentionOrder[];
	readonly peerEstimate: PeerEstimateSnapshot | null;
	readonly recentYesTakerShares: number;
	readonly recentYesMidJumpCents: number;
}

export interface PassiveNoRunFacts {
	readonly nowMs: number;
	readonly book: MentionBookSnapshot | null;
	readonly bookObservedAtMs: number | null;
	readonly shieldObservedAtMs: number | null;
}

export function splitPassiveNoInput(input: PassiveNoMentionInput): {
	facts: PassiveNoDecisionFacts;
	runFacts: PassiveNoRunFacts;
} {
	return {
		facts: {
			ticker: input.ticker,
			eventTicker: input.eventTicker,
			symbol: input.symbol,
			word: input.word,
			callStartMs: input.callStartMs,
			guardStatus: input.guardStatus,
			guardEffectiveWordCapUsd: input.guardEffectiveWordCapUsd,
			edgarFilingTriggered: input.edgarFilingTriggered,
			heldNoShares: input.heldNoShares,
			ownOrders: input.ownOrders,
			peerEstimate: input.peerEstimate,
			recentYesTakerShares: input.recentYesTakerShares,
			recentYesMidJumpCents: input.recentYesMidJumpCents,
		},
		runFacts: {
			nowMs: input.nowMs,
			book: input.book,
			bookObservedAtMs: input.bookObservedAtMs,
			shieldObservedAtMs: input.shieldObservedAtMs,
		},
	};
}

export function joinPassiveNoInput(
	facts: PassiveNoDecisionFacts,
	runFacts: PassiveNoRunFacts,
): PassiveNoMentionInput {
	return {
		ticker: facts.ticker,
		eventTicker: facts.eventTicker,
		symbol: facts.symbol,
		word: facts.word,
		callStartMs: facts.callStartMs,
		guardStatus: facts.guardStatus,
		guardEffectiveWordCapUsd: facts.guardEffectiveWordCapUsd,
		edgarFilingTriggered: facts.edgarFilingTriggered,
		heldNoShares: facts.heldNoShares,
		ownOrders: facts.ownOrders,
		peerEstimate: facts.peerEstimate,
		recentYesTakerShares: facts.recentYesTakerShares,
		recentYesMidJumpCents: facts.recentYesMidJumpCents,
		nowMs: runFacts.nowMs,
		book: runFacts.book,
		bookObservedAtMs: runFacts.bookObservedAtMs,
		shieldObservedAtMs: runFacts.shieldObservedAtMs,
	};
}

function tickScale(tickSize: number): number {
	return Math.round(1 / tickSize);
}

function floorToTick(price: number, scale: number): number {
	return Math.floor(price * scale + TICK_EPS) / scale;
}

function ceilToTick(price: number, scale: number): number {
	return Math.ceil(price * scale - TICK_EPS) / scale;
}

function cancelAllOwned(
	input: PassiveNoMentionInput,
	reason: PassiveNoMentionReason,
): CanonicalEarningsCancellation[] {
	return input.ownOrders.map((o) => ({
		order_id: o.orderId,
		reason,
		event_ticker: input.eventTicker,
		ticker: input.ticker,
	}));
}

export function planPassiveNoMention(
	input: PassiveNoMentionInput,
	config: PassiveNoMentionConfig,
): CanonicalEarningsDecision {
	const scale = tickScale(config.tickSize);
	const tick = config.tickSize;
	const marketId = `prediction-market:kalshi:${input.ticker}`;

	// 1. Fail-closed on missing/stale/incoherent book, shield, or call clock.
	const bookAgeMs =
		input.bookObservedAtMs !== null
			? input.nowMs - input.bookObservedAtMs
			: Number.POSITIVE_INFINITY;
	const shieldAgeMs =
		input.shieldObservedAtMs !== null
			? input.nowMs - input.shieldObservedAtMs
			: Number.POSITIVE_INFINITY;

	if (
		input.book === null ||
		input.callStartMs === null ||
		!Number.isFinite(input.callStartMs) ||
		!(
			input.book.bestNoBid > 0 &&
			input.book.bestNoBid < input.book.bestNoAsk &&
			input.book.bestNoAsk < 1
		) ||
		bookAgeMs < 0 ||
		bookAgeMs > config.maxBookAgeMs ||
		shieldAgeMs < 0 ||
		shieldAgeMs > config.maxShieldAgeMs
	) {
		return {
			status: "blocked",
			reason: "stale_or_missing_fact",
			orders: [],
			cancellations: cancelAllOwned(input, "stale_or_missing_fact"),
			diagnostics: {
				bookAgeMs: Number.isFinite(bookAgeMs) ? bookAgeMs : null,
				shieldAgeMs: Number.isFinite(shieldAgeMs) ? shieldAgeMs : null,
				hasCallStart: input.callStartMs !== null,
			},
		};
	}

	const book = input.book;
	const noMid = (book.bestNoBid + book.bestNoAsk) / 2;
	const yesMid = 1 - noMid;
	const spreadCents = (book.bestNoAsk - book.bestNoBid) * 100;
	const hoursToCallStart = (input.callStartMs - input.nowMs) / 3_600_000;

	// 2. Assignment guard halt cancels all resting quotes immediately.
	if (input.guardStatus === "halt") {
		return {
			status: "skipped",
			reason: "guard_halted",
			orders: [],
			cancellations: cancelAllOwned(input, "guard_halted"),
			diagnostics: { hoursToCallStart },
		};
	}

	// 3. SEC EDGAR 8-K / 6-K filing shield.
	if (input.edgarFilingTriggered) {
		return {
			status: input.ownOrders.length > 0 ? "ready" : "skipped",
			reason: "shield_edgar_filing_cancel",
			orders: [],
			cancellations: cancelAllOwned(input, "shield_edgar_filing_cancel"),
			diagnostics: { hoursToCallStart },
		};
	}

	// 4. Optional pre-call flatten window (posts strictly passive SELL NO if holding inventory).
	if (
		config.exitMode === "flatten_pre_call" &&
		input.heldNoShares >= 1 &&
		hoursToCallStart <= config.flattenBeforeCallHours &&
		hoursToCallStart > config.preCallCancelHours
	) {
		const rawSell = Math.max(book.bestNoBid + tick, book.bestNoAsk);
		const sellPrice = ceilToTick(Math.min(1 - tick, rawSell), scale);
		const sellShares = Math.floor(input.heldNoShares);
		const matchingSell = input.ownOrders.find(
			(o) =>
				o.side === "SELL" &&
				Math.abs(o.limitPrice - sellPrice) < tick / 2 &&
				Math.abs(o.shares - sellShares) < 1,
		);
		const cancels = input.ownOrders
			.filter((o) => o !== matchingSell)
			.map((o) => ({
				order_id: o.orderId,
				reason: "flatten_exit_posted",
				event_ticker: input.eventTicker,
				ticker: input.ticker,
			}));
		const orders: CanonicalEarningsOrder[] = matchingSell
			? []
			: [
					{
						market_id: marketId,
						event_ticker: input.eventTicker,
						ticker: input.ticker,
						outcome: "NO",
						side: "SELL",
						size_usd: Number((sellShares * sellPrice).toFixed(4)),
						shares: sellShares,
						limit_price: sellPrice,
						post_only: true,
						position_branch: "pre_call_flatten_no",
					},
				];
		return {
			status: orders.length > 0 || cancels.length > 0 ? "ready" : "skipped",
			reason:
				orders.length > 0 || cancels.length > 0
					? "flatten_exit_posted"
					: "holding_existing_quote",
			orders,
			cancellations: cancels,
			diagnostics: { hoursToCallStart, sellPrice, sellShares },
		};
	}

	// 5. Hard pre-call cancel shield.
	if (hoursToCallStart <= config.preCallCancelHours) {
		return {
			status: input.ownOrders.length > 0 ? "ready" : "skipped",
			reason: "shield_call_imminent_cancel",
			orders: [],
			cancellations: cancelAllOwned(input, "shield_call_imminent_cancel"),
			diagnostics: { hoursToCallStart },
		};
	}

	// 6. Causal toxic-flow / wide-spread freeze.
	if (
		input.recentYesTakerShares >= config.toxicYesFlowShares ||
		input.recentYesMidJumpCents >= config.toxicMidJumpCents ||
		spreadCents > config.maxSpreadCents + TICK_EPS
	) {
		return {
			status: "skipped",
			reason: "toxic_flow_freeze",
			orders: [],
			cancellations: cancelAllOwned(input, "toxic_flow_freeze"),
			diagnostics: {
				hoursToCallStart,
				spreadCents,
				recentYesTakerShares: input.recentYesTakerShares,
				recentYesMidJumpCents: input.recentYesMidJumpCents,
			},
		};
	}

	// Compute target passive NO bid price strictly quantized and <= bestNoAsk - tick.
	const maxPassiveBid = floorToTick(book.bestNoAsk - tick, scale);
	const baseFair = computeMentionFairValue({
		yesMid,
		refNoPrice: noMid,
		peerEstimate: input.peerEstimate,
		peerWeight: config.peerWeight,
		structuralYesBiasLogit: config.structuralYesBiasLogit,
		bestYesBidSize: book.bestYesBidSize,
		bestNoBidSize: book.bestNoBidSize,
		spreadCents,
		recentYesTakerShares: input.recentYesTakerShares,
		recentYesMidJumpCents: input.recentYesMidJumpCents,
	});
	const fairCapBid = floorToTick(
		baseFair.pHatNo - config.fairMarginCents / 100,
		scale,
	);
	let candidateBid = book.bestNoBid;
	if (config.quoteMode === "improve_one_tick") {
		candidateBid = Math.min(book.bestNoBid + tick, maxPassiveBid);
	} else if (config.quoteMode === "fair_minus_margin") {
		candidateBid = Math.min(maxPassiveBid, fairCapBid);
	}
	const targetBid = floorToTick(
		Math.max(tick, Math.min(candidateBid, maxPassiveBid, fairCapBid)),
		scale,
	);
	const targetEdgeCents = (baseFair.pHatNo - targetBid) * 100;

	// 6b. Optional NO price-band gate (e.g. minNoBidPrice=0.11 excludes 1c-10c longshots).
	const minNoBid = config.minNoBidPrice ?? 0;
	const maxNoBid = config.maxNoBidPrice ?? 1;
	if (targetBid < minNoBid - TICK_EPS || targetBid > maxNoBid + TICK_EPS) {
		return {
			status: "skipped",
			reason: "no_price_out_of_band",
			orders: [],
			cancellations: cancelAllOwned(input, "no_price_out_of_band"),
			diagnostics: {
				hoursToCallStart,
				pHatNo: baseFair.pHatNo,
				targetBid,
				minNoBidPrice: minNoBid,
				maxNoBidPrice: maxNoBid,
			},
		};
	}

	// 7. Entry window, visible depth, and minimum edge gates.
	const remainingBudgetUsd = Math.max(
		0,
		Math.min(config.wordCapUsd, input.guardEffectiveWordCapUsd),
	);
	const shares =
		targetBid > 0 ? Math.floor(remainingBudgetUsd / targetBid + TICK_EPS) : 0;

	if (
		hoursToCallStart > config.entryWindowMaxHours ||
		book.visibleNoBidDepthShares < config.minBookDepthShares ||
		targetEdgeCents < config.minNoEdgeCents - TICK_EPS ||
		shares < 1 ||
		targetBid >= book.bestNoAsk - TICK_EPS
	) {
		return {
			status: "skipped",
			reason: "no_edge_or_thin_book",
			orders: [],
			cancellations: cancelAllOwned(input, "no_edge_or_thin_book"),
			diagnostics: {
				hoursToCallStart,
				pHatNo: baseFair.pHatNo,
				targetBid,
				targetEdgeCents,
				visibleNoBidDepthShares: book.visibleNoBidDepthShares,
				remainingBudgetUsd,
				shares,
			},
		};
	}

	// 8. Zero-churn keep when an identical passive BUY NO quote already rests.
	const matchingBuy = input.ownOrders.find(
		(o) =>
			o.side === "BUY" &&
			Math.abs(o.limitPrice - targetBid) < tick / 2 &&
			Math.abs(o.shares - shares) < 1,
	);
	if (matchingBuy && input.ownOrders.length === 1) {
		return {
			status: "skipped",
			reason: "holding_existing_quote",
			orders: [],
			cancellations: [],
			diagnostics: {
				hoursToCallStart,
				pHatNo: baseFair.pHatNo,
				targetBid,
				targetEdgeCents,
				shares,
				bookImbalance: baseFair.bookImbalance,
			},
		};
	}

	const cancellations: CanonicalEarningsCancellation[] = input.ownOrders
		.filter((o) => o !== matchingBuy)
		.map((o) => ({
			order_id: o.orderId,
			reason: "quoted_passive_no_bid",
			event_ticker: input.eventTicker,
			ticker: input.ticker,
		}));
	const orders: CanonicalEarningsOrder[] = matchingBuy
		? []
		: [
				{
					market_id: marketId,
					event_ticker: input.eventTicker,
					ticker: input.ticker,
					outcome: "NO",
					side: "BUY",
					size_usd: Number((shares * targetBid).toFixed(4)),
					shares,
					limit_price: targetBid,
					post_only: true,
					position_branch: "passive_no_mention",
				},
			];

	return {
		status: "ready",
		reason: "quoted_passive_no_bid",
		orders,
		cancellations,
		diagnostics: {
			hoursToCallStart,
			pHatNo: baseFair.pHatNo,
			targetBid,
			targetEdgeCents,
			shares,
			bookImbalance: baseFair.bookImbalance,
			stoikovYesMicro: baseFair.stoikovYesMicro,
			peerSampleCount: baseFair.peerSampleCount,
		},
	};
}

/**
 * Committed SHA-256 content digest lives in `./planner-digest.ts` (outside the hashed pure files,
 * matching `market-maker/runtime/planner-digest.ts` and `rewards-maker/runtime/planner-digest.ts`).
 */

export const PASSIVE_NO_MENTION_DEFINITION: EarningsAlgorithmDefinition<
	PassiveNoMentionInput,
	PassiveNoMentionConfig
> = Object.freeze({
	algorithmId: EARNINGS_ALGORITHM_ID,
	codeVersion: "kalshi-earnings-passive-no/0.2.0",
	inputContractVersion: "passive-no-mention-input/0.1.0",
	configSchemaVersion: "passive-no-mention-config/0.1.0",
	nativeTrigger: "book_change",
	parseInput: parsePassiveNoMentionInput,
	parseConfig: parsePassiveNoMentionConfig,
	decide: planPassiveNoMention,
	splitInput: splitPassiveNoInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinPassiveNoInput(
			facts as PassiveNoDecisionFacts,
			runFacts as PassiveNoRunFacts,
		);
	},
	reasonClasses: PASSIVE_NO_MENTION_REASON_CLASSES,
});
