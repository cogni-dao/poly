// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/planner/plan`
 * Purpose: Pure, zero-I/O planner for `poly.macro-parity` — prices verified
 *   BLS/BEA US macro brackets from PAV-smoothed Kalshi cumulative survival
 *   curves (`maker_only` post-only passive quotes at `$0` fee, or
 *   `diagnostic_cross` with exact dynamic taker fees and top-book depth checks),
 *   enforces dual `maxCloseDeltaHours` schedule guards, release freezes,
 *   dynamic edge/spread/hold/feed cancels, and exact integer tick parity at
 *   `scale=100` (`0.01`) and `scale=1000` (`0.001`).
 * Scope: Pure. Relative imports only. Zero external imports, zero clocks, zero
 *   USD loss/capital caps (`ONE_CAP_LAYER`: caps belong in `risk.*`).
 * Invariants:
 *   - SAME_INPUT_SAME_OUTPUT — deterministic evaluation and sorted output.
 *   - UNKNOWN_REFUSES — missing, malformed, or stale facts fail closed.
 *   - MAKER_POST_ONLY — `maker_only` never crosses `bestAsk`.
 *   - HARD_UPPER_TAIL_BAN — entry prices `>= 0.96` are always refused.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078
 * @public
 */

import {
	buildMacroSurvivalCurve,
	evalBracketConservative,
	evalBracketFromSurvival,
	type MacroKalshiStrikeQuote,
	type MacroSurvivalBracketSpec,
} from "./survival-pav";

export const MACRO_PARITY_ALGORITHM_ID = "poly.macro-parity" as const;
export const MACRO_PARITY_CODE_VERSION =
	"macro-parity/kalshi-survival-pav" as const;
export const MACRO_PARITY_CONFIG_CONTRACT =
	"macro-parity-config-contract" as const;

export const HARD_UPPER_TAIL_BAN_PRICE = 0.96;
export const MAX_KALSHI_STRIKES = 64;

export const MACRO_PARITY_ALLOWED_SERIES = [
	"KXCPI",
	"KXCPICORE",
	"KXCPICOREYOY",
	"KXCPIYOY",
	"KXPAYROLLS",
	"KXPCECORE",
	"KXU3",
] as const;

export type MacroParitySeriesTicker =
	(typeof MACRO_PARITY_ALLOWED_SERIES)[number];

const ALLOWED_SERIES_SET: ReadonlySet<string> = new Set(
	MACRO_PARITY_ALLOWED_SERIES,
);

const EPS = 1e-9;

export const MACRO_PARITY_REASONS = [
	"entry_quote_placed",
	"cross_order_placed",
	"cancel_open_orders",
	"exit_quote_placed",
	"no_edge",
	"price_out_of_band",
	"book_one_sided",
	"book_spread_too_wide",
	"already_entered_holding",
	"insufficient_slot_capacity",
	"insufficient_top_book",
	"inside_release_freeze",
	"invalid_input",
	"pending_dispute_review",
	"market_not_accepting",
	"reference_feed_missing",
	"reference_feed_stale",
	"reference_curve_invalid",
	"kalshi_spread_too_wide",
	"release_schedule_mismatch",
	"fee_rate_exceeded",
	"book_stale",
] as const;

export type MacroParityReason = (typeof MACRO_PARITY_REASONS)[number];

export type MacroParityExecutionMode = "maker_only" | "diagnostic_cross";

export interface MacroParityConfig {
	readonly executionMode: MacroParityExecutionMode;
	readonly useConservativeKalshiBounds: boolean;
	readonly minEdgeCents: number;
	readonly cancelEdgeCents: number;
	readonly maxKalshiStrikeSpreadCents: number;
	readonly minKalshiStrikes: number;
	readonly maxPolySpreadCents: number;
	readonly minEntryPrice: number;
	readonly maxEntryPrice: number;
	readonly minLeadTimeSec: number;
	readonly maxCloseDeltaHours: number;
	readonly maxFeedAgeSec: number;
	readonly maxQuoteHoldSec: number;
	readonly sizeShares: number;
	readonly allowYesEntry: boolean;
	readonly allowNoEntry: boolean;
	readonly enablePassiveExit: boolean;
	readonly crossSlippageCents: number;
	readonly maxTakerFeeRate: number;
	readonly minTopBookShares: number;
}

export const DEFAULT_MACRO_PARITY_CONFIG: MacroParityConfig = Object.freeze({
	executionMode: "maker_only",
	useConservativeKalshiBounds: true,
	minEdgeCents: 2,
	cancelEdgeCents: 1,
	maxKalshiStrikeSpreadCents: 6,
	minKalshiStrikes: 2,
	maxPolySpreadCents: 18,
	minEntryPrice: 0.05,
	maxEntryPrice: 0.95,
	minLeadTimeSec: 3_600,
	maxCloseDeltaHours: 48,
	maxFeedAgeSec: 600,
	maxQuoteHoldSec: 3_600,
	sizeShares: 25,
	allowYesEntry: true,
	allowNoEntry: true,
	enablePassiveExit: false,
	crossSlippageCents: 0,
	maxTakerFeeRate: 0.02,
	minTopBookShares: 5,
});

export interface MacroParityFeeDescriptor {
	readonly r: number;
	readonly e: number;
	readonly to: boolean;
}

export interface MacroParityBookTop {
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly bestBidShares?: number | null | undefined;
	readonly bestAskShares?: number | null | undefined;
}

export interface MacroParityOpenOrder {
	readonly orderId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly price: number;
	readonly shares: number;
	readonly placedAtMs: number;
}

export interface MacroParityReferenceCurve {
	readonly seriesTicker: MacroParitySeriesTicker;
	readonly eventTicker: string;
	readonly strikes: readonly MacroKalshiStrikeQuote[];
	readonly observedAtMs: number | null;
	readonly receiptAtMs: number | null;
}

export interface MacroParityInput {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly seriesTicker: MacroParitySeriesTicker;
	readonly bracket: MacroSurvivalBracketSpec;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly polyCloseUtcMs: number;
	readonly kalshiCloseUtcMs: number;
	readonly referenceCurve: MacroParityReferenceCurve | null;
	readonly feeDescriptor: MacroParityFeeDescriptor | null;
	readonly heldTokenId: string | null;
	readonly heldShares: number;
	readonly yesShares: number;
	readonly noShares: number;
	readonly nowMs: number;
	readonly acceptingOrders: boolean;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly yesBook: MacroParityBookTop | null;
	readonly noBook: MacroParityBookTop | null;
	readonly yesBookObservedAtMs: number | null;
	readonly noBookObservedAtMs: number | null;
	readonly openOrders: readonly MacroParityOpenOrder[];
	readonly firstEntryFilledAtMs: number | null;
	readonly slotCapacityUsd: number | null;
}

export interface MacroParityDesiredOrder {
	readonly tokenId: string;
	readonly outcome: "YES" | "NO";
	readonly side: "BUY" | "SELL";
	readonly sizeUsdc: number;
	readonly shares: number;
	readonly limitPrice: number;
	readonly positionBranch: "entry_yes" | "entry_no" | "exit_yes" | "exit_no";
}

export interface MacroParityCancellation {
	readonly orderId: string;
	readonly reason: MacroParityReason;
	readonly tokenId: string;
}

export interface MacroParityPlan {
	readonly status: "ready" | "skipped" | "blocked";
	readonly reason: MacroParityReason;
	readonly orders: readonly MacroParityDesiredOrder[];
	readonly cancellations: readonly MacroParityCancellation[];
	readonly diagnostics: Readonly<Record<string, unknown>>;
}

function normalizeZero(n: number): number {
	return n === 0 ? 0 : n;
}

function tickScale(tickSize: number): number | null {
	if (!Number.isFinite(tickSize) || tickSize <= 0 || tickSize > 0.1) {
		return null;
	}
	const scale = Math.round(1 / tickSize);
	if (!Number.isInteger(scale) || scale <= 0) return null;
	if (Math.abs(scale * tickSize - 1) > 1e-6) return null;
	return scale;
}

/** Exact integer tick floor for `scale=100` (`0.01`) and `scale=1000` (`0.001`). */
export function floorToTick(price: number, tickSize: number): number | null {
	const scale = tickScale(tickSize);
	if (scale === null || !Number.isFinite(price)) return null;
	return normalizeZero(Math.floor(price * scale + EPS) / scale);
}

/** Exact integer tick ceiling for `scale=100` (`0.01`) and `scale=1000` (`0.001`). */
export function ceilToTick(price: number, tickSize: number): number | null {
	const scale = tickScale(tickSize);
	if (scale === null || !Number.isFinite(price)) return null;
	return normalizeZero(Math.ceil(price * scale - EPS) / scale);
}

/** Validates a Polymarket CLOB dynamic fee descriptor `{ r, e, to }`. */
export function isValidFeeDescriptor(
	fd: MacroParityFeeDescriptor | null | undefined,
): fd is MacroParityFeeDescriptor {
	return (
		fd !== null &&
		fd !== undefined &&
		Number.isFinite(fd.r) &&
		fd.r >= 0 &&
		Number.isFinite(fd.e) &&
		fd.e >= 0 &&
		typeof fd.to === "boolean"
	);
}

/**
 * Exact dynamic taker fee per share matching Probe C3:
 * `round(r * (p * (1 - p))^e, 5)`. Returns `0` for boundary prices or `r <= 0`.
 */
export function takerFeePerShare(
	price: number,
	fd: MacroParityFeeDescriptor | null | undefined,
): number {
	if (!isValidFeeDescriptor(fd) || fd.r <= 0) return 0;
	if (!(price > 0 && price < 1)) return 0;
	return Math.round(fd.r * (price * (1 - price)) ** fd.e * 1e5) / 1e5;
}

function priceToFloorTicks(price: number, scale: number): number {
	return Math.floor(price * scale + EPS);
}

function priceToCeilTicks(price: number, scale: number): number {
	return Math.ceil(price * scale - EPS);
}

function ticksToPrice(ticks: number, scale: number): number {
	return normalizeZero(ticks / scale);
}

function floorShares(shares: number): number {
	return normalizeZero(Math.floor(shares * 100 + EPS) / 100);
}

function roundUsdc(amount: number): number {
	return normalizeZero(Math.round(amount * 100) / 100);
}

function compareOrderIds(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function sortedOrders(
	orders: readonly MacroParityOpenOrder[],
): MacroParityOpenOrder[] {
	return [...orders].sort((a, b) => compareOrderIds(a.orderId, b.orderId));
}

function cancelOrders(
	orders: readonly MacroParityOpenOrder[],
	reason: MacroParityReason,
): MacroParityCancellation[] {
	return orders.map((order) => ({
		orderId: order.orderId,
		reason,
		tokenId: order.tokenId,
	}));
}

function isFreshTimestamp(
	nowMs: number,
	observedAtMs: number | null,
	maxAgeSec: number,
): boolean {
	if (observedAtMs === null || !Number.isFinite(observedAtMs)) return false;
	const ageMs = nowMs - observedAtMs;
	return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= maxAgeSec * 1_000;
}

function isMalformedBook(book: MacroParityBookTop): boolean {
	if (
		!Number.isFinite(book.bestBid) ||
		!Number.isFinite(book.bestAsk) ||
		book.bestBid < 0 ||
		book.bestAsk > 1
	) {
		return true;
	}
	if (
		book.bestBidShares !== undefined &&
		book.bestBidShares !== null &&
		(!Number.isFinite(book.bestBidShares) || book.bestBidShares < 0)
	) {
		return true;
	}
	if (
		book.bestAskShares !== undefined &&
		book.bestAskShares !== null &&
		(!Number.isFinite(book.bestAskShares) || book.bestAskShares < 0)
	) {
		return true;
	}
	return false;
}

function isOneSidedOrCrossedBook(book: MacroParityBookTop): boolean {
	return book.bestBid <= 0 || book.bestAsk >= 1 || book.bestBid >= book.bestAsk;
}

function isConfigValid(config: MacroParityConfig): boolean {
	if (
		config.executionMode !== "maker_only" &&
		config.executionMode !== "diagnostic_cross"
	) {
		return false;
	}
	return (
		typeof config.useConservativeKalshiBounds === "boolean" &&
		Number.isFinite(config.minEdgeCents) &&
		config.minEdgeCents >= 0 &&
		Number.isFinite(config.cancelEdgeCents) &&
		config.cancelEdgeCents >= 0 &&
		config.cancelEdgeCents <= config.minEdgeCents &&
		Number.isFinite(config.maxKalshiStrikeSpreadCents) &&
		config.maxKalshiStrikeSpreadCents > 0 &&
		Number.isInteger(config.minKalshiStrikes) &&
		config.minKalshiStrikes >= 2 &&
		Number.isFinite(config.maxPolySpreadCents) &&
		config.maxPolySpreadCents > 0 &&
		Number.isFinite(config.minEntryPrice) &&
		config.minEntryPrice > 0 &&
		config.minEntryPrice <= 0.95 &&
		Number.isFinite(config.maxEntryPrice) &&
		config.maxEntryPrice > 0 &&
		config.maxEntryPrice < HARD_UPPER_TAIL_BAN_PRICE &&
		config.minEntryPrice < config.maxEntryPrice &&
		Number.isFinite(config.minLeadTimeSec) &&
		config.minLeadTimeSec >= 0 &&
		Number.isFinite(config.maxCloseDeltaHours) &&
		config.maxCloseDeltaHours >= 0 &&
		Number.isFinite(config.maxFeedAgeSec) &&
		config.maxFeedAgeSec > 0 &&
		Number.isFinite(config.maxQuoteHoldSec) &&
		config.maxQuoteHoldSec > 0 &&
		Number.isFinite(config.sizeShares) &&
		config.sizeShares > 0 &&
		typeof config.allowYesEntry === "boolean" &&
		typeof config.allowNoEntry === "boolean" &&
		typeof config.enablePassiveExit === "boolean" &&
		Number.isFinite(config.crossSlippageCents) &&
		config.crossSlippageCents >= 0 &&
		Number.isFinite(config.maxTakerFeeRate) &&
		config.maxTakerFeeRate >= 0 &&
		Number.isFinite(config.minTopBookShares) &&
		config.minTopBookShares >= 0
	);
}

function isMultipleOf1000(v: number): boolean {
	return Number.isFinite(v) && Number.isInteger(v) && Math.abs(v) % 1000 === 0;
}

function isBracketValid(bracket: MacroSurvivalBracketSpec): boolean {
	if (bracket.unit === "jobs") {
		if (!isMultipleOf1000(bracket.lo10)) return false;
		switch (bracket.op) {
			case "between":
				return (
					bracket.hi10 !== null &&
					isMultipleOf1000(bracket.hi10) &&
					bracket.hi10 > bracket.lo10
				);
			case "le":
			case "lt":
			case "ge":
			case "gt":
				return bracket.hi10 === null;
			default:
				return false;
		}
	}
	if (bracket.unit !== undefined && bracket.unit !== "tenths") return false;
	if (!Number.isInteger(bracket.lo10)) return false;
	switch (bracket.op) {
		case "eq":
			return bracket.hi10 === bracket.lo10;
		case "between":
			return (
				bracket.hi10 !== null &&
				Number.isInteger(bracket.hi10) &&
				bracket.hi10 > bracket.lo10
			);
		case "le":
		case "lt":
		case "ge":
		case "gt":
			return bracket.hi10 === null;
		default:
			return false;
	}
}

function failCancelAll(
	status: "blocked" | "skipped",
	reason: MacroParityReason,
	openSorted: readonly MacroParityOpenOrder[],
	diagnostics: Readonly<Record<string, unknown>> = {},
): MacroParityPlan {
	return {
		status,
		reason,
		orders: [],
		cancellations: cancelOrders(openSorted, reason),
		diagnostics,
	};
}

function hasInvalidCoreInput(input: MacroParityInput): string | null {
	if (
		!input.conditionId.trim() ||
		!input.eventId.trim() ||
		!input.eventSlug.trim() ||
		!input.bracketLabel.trim() ||
		!input.yesTokenId.trim() ||
		!input.noTokenId.trim()
	) {
		return "missing_identifier";
	}
	if (input.yesTokenId === input.noTokenId) return "identical_token_ids";
	if (!ALLOWED_SERIES_SET.has(input.seriesTicker)) {
		return "unsupported_series";
	}
	if (!isBracketValid(input.bracket)) {
		return "invalid_bracket_spec";
	}
	if (input.seriesTicker === "KXPAYROLLS" && input.bracket.unit !== "jobs") {
		return "invalid_bracket_spec";
	}
	if (input.seriesTicker !== "KXPAYROLLS" && input.bracket.unit === "jobs") {
		return "invalid_bracket_spec";
	}
	if (input.tickSize === null || tickScale(input.tickSize) === null) {
		return "invalid_tick_size";
	}
	if (
		input.minOrderShares === null ||
		!Number.isFinite(input.minOrderShares) ||
		input.minOrderShares <= 0
	) {
		return "invalid_min_order_shares";
	}
	if (
		!Number.isFinite(input.nowMs) ||
		!Number.isFinite(input.polyCloseUtcMs) ||
		!Number.isFinite(input.kalshiCloseUtcMs)
	) {
		return "invalid_clock_bounds";
	}
	if (
		input.feeDescriptor !== null &&
		!isValidFeeDescriptor(input.feeDescriptor)
	) {
		return "invalid_fee_descriptor";
	}
	if (
		!Number.isFinite(input.heldShares) ||
		!Number.isFinite(input.yesShares) ||
		!Number.isFinite(input.noShares) ||
		input.heldShares < 0 ||
		input.yesShares < 0 ||
		input.noShares < 0
	) {
		return "invalid_position_shares";
	}
	if (input.yesShares > 0 && input.noShares > 0) {
		return "both_sides_held";
	}
	if (input.heldShares > 0) {
		if (
			input.heldTokenId !== input.yesTokenId &&
			input.heldTokenId !== input.noTokenId
		) {
			return "held_token_mismatch";
		}
		if (input.heldTokenId === input.yesTokenId && input.noShares > 0) {
			return "held_token_conflict";
		}
		if (input.heldTokenId === input.noTokenId && input.yesShares > 0) {
			return "held_token_conflict";
		}
	} else if (input.yesShares > 0 || input.noShares > 0) {
		return "inconsistent_position_shares";
	}
	return null;
}

/**
 * Pure zero-I/O planner for `poly.macro-parity`. Evaluates fail-closed gates
 * deterministically and returns plain economic order/cancel intents.
 */
export function planMacroParityOrders(args: {
	readonly input: MacroParityInput;
	readonly config: MacroParityConfig;
}): MacroParityPlan {
	const { input, config } = args;
	const openSorted = sortedOrders(input.openOrders);

	// (a) Invalid config/input -> cancel-all.
	if (!isConfigValid(config)) {
		return failCancelAll("blocked", "invalid_input", openSorted, {
			detail: "invalid_config",
		});
	}
	const inputIssue = hasInvalidCoreInput(input);
	if (inputIssue !== null) {
		return failCancelAll("blocked", "invalid_input", openSorted, {
			detail: inputIssue,
		});
	}

	const tick = input.tickSize as number;
	const scale = tickScale(tick) as number;
	const minOrderShares = input.minOrderShares as number;

	// (b) Dispute/review or market not accepting orders -> cancel-all.
	if (input.umaDisputed === true || input.pendingReview === true) {
		return failCancelAll("blocked", "pending_dispute_review", openSorted, {
			umaDisputed: input.umaDisputed === true,
			pendingReview: input.pendingReview === true,
		});
	}
	if (input.acceptingOrders !== true) {
		return failCancelAll("blocked", "market_not_accepting", openSorted, {
			detail: "accepting_orders_false",
		});
	}

	// (c) Dual release schedule mismatch & release freeze guards -> cancel-all.
	const closeDeltaHours =
		Math.abs(input.polyCloseUtcMs - input.kalshiCloseUtcMs) / 3_600_000;
	if (closeDeltaHours > config.maxCloseDeltaHours + EPS) {
		return failCancelAll("blocked", "release_schedule_mismatch", openSorted, {
			closeDeltaHours: Number(closeDeltaHours.toFixed(4)),
			maxCloseDeltaHours: config.maxCloseDeltaHours,
		});
	}
	const effectiveCloseMs = Math.min(
		input.polyCloseUtcMs,
		input.kalshiCloseUtcMs,
	);
	const leadTimeSec = (effectiveCloseMs - input.nowMs) / 1_000;
	if (leadTimeSec < config.minLeadTimeSec - EPS) {
		return failCancelAll("skipped", "inside_release_freeze", openSorted, {
			leadTimeSec: Number(leadTimeSec.toFixed(1)),
			minLeadTimeSec: config.minLeadTimeSec,
		});
	}

	// (d) Fee gate for diagnostic_cross -> cancel-all if missing/invalid or above bound.
	if (config.executionMode === "diagnostic_cross") {
		if (
			!isValidFeeDescriptor(input.feeDescriptor) ||
			input.feeDescriptor.r > config.maxTakerFeeRate + EPS
		) {
			return failCancelAll("blocked", "fee_rate_exceeded", openSorted, {
				feeRate: input.feeDescriptor?.r ?? null,
				maxTakerFeeRate: config.maxTakerFeeRate,
			});
		}
	}

	// (e) Reference curve presence, freshness, PAV construction, bracket eval, spread gate.
	const curveRef = input.referenceCurve;
	if (curveRef === null) {
		return failCancelAll("blocked", "reference_feed_missing", openSorted, {
			detail: "reference_curve_null",
		});
	}
	if (
		!isFreshTimestamp(
			input.nowMs,
			curveRef.observedAtMs,
			config.maxFeedAgeSec,
		) ||
		!isFreshTimestamp(input.nowMs, curveRef.receiptAtMs, config.maxFeedAgeSec)
	) {
		return failCancelAll("blocked", "reference_feed_stale", openSorted, {
			observedAtMs: curveRef.observedAtMs,
			receiptAtMs: curveRef.receiptAtMs,
			maxFeedAgeSec: config.maxFeedAgeSec,
		});
	}
	if (
		curveRef.seriesTicker !== input.seriesTicker ||
		!curveRef.eventTicker.trim() ||
		curveRef.strikes.length > MAX_KALSHI_STRIKES
	) {
		return failCancelAll("blocked", "reference_curve_invalid", openSorted, {
			detail: "reference_metadata_mismatch",
		});
	}
	const built = buildMacroSurvivalCurve(
		curveRef.strikes,
		config.minKalshiStrikes,
	);
	if (built === null) {
		return failCancelAll("blocked", "reference_curve_invalid", openSorted, {
			detail: "invalid_survival_curve",
		});
	}

	let fairYesLow: number;
	let fairYesHigh: number;
	let maxKalshiSpd: number;
	let fairYesMid: number;
	const midEval = evalBracketFromSurvival(
		input.bracket,
		built.sMid,
		built.hsMap,
		built.spdMap,
	);
	const consEval = evalBracketConservative(
		input.bracket,
		built.sBid,
		built.sAsk,
		built.spdMap,
	);

	if (config.useConservativeKalshiBounds) {
		if (consEval === null) {
			return failCancelAll("blocked", "reference_curve_invalid", openSorted, {
				detail: "missing_conservative_flanking_strike",
			});
		}
		fairYesLow = consEval.pLow;
		fairYesHigh = consEval.pHigh;
		maxKalshiSpd = consEval.maxSpd;
		fairYesMid = midEval ? midEval.p : (consEval.pLow + consEval.pHigh) / 2;
	} else {
		if (midEval === null) {
			return failCancelAll("blocked", "reference_curve_invalid", openSorted, {
				detail: "missing_mid_flanking_strike",
			});
		}
		fairYesLow = Math.max(0, midEval.p - midEval.hs);
		fairYesHigh = Math.min(1, midEval.p + midEval.hs);
		maxKalshiSpd = midEval.maxSpd;
		fairYesMid = midEval.p;
	}

	const maxKalshiSpdCents = maxKalshiSpd * 100;
	if (maxKalshiSpdCents > config.maxKalshiStrikeSpreadCents + EPS) {
		return failCancelAll("blocked", "kalshi_spread_too_wide", openSorted, {
			maxKalshiStrikeSpreadCents: Number(maxKalshiSpdCents.toFixed(3)),
			limitCents: config.maxKalshiStrikeSpreadCents,
		});
	}

	const fairNoLow = 1 - fairYesHigh;

	// (f) Position held -> cancel residual BUYs; optionally manage passive exit.
	if (input.heldShares > 0 && input.heldTokenId !== null) {
		const isYes = input.heldTokenId === input.yesTokenId;
		const exitTokenId = input.heldTokenId;
		const exitOutcome: "YES" | "NO" = isYes ? "YES" : "NO";
		const residualBuys = openSorted.filter((order) => order.side === "BUY");
		const restingSells = openSorted.filter((order) => order.side === "SELL");

		if (!config.enablePassiveExit) {
			const cancellations = cancelOrders(openSorted, "already_entered_holding");
			return {
				status: cancellations.length > 0 ? "ready" : "skipped",
				reason: "already_entered_holding",
				orders: [],
				cancellations,
				diagnostics: {
					detail: "passive_exit_disabled",
					outcome: exitOutcome,
					heldShares: input.heldShares,
					fairYesLow: Number(fairYesLow.toFixed(6)),
					fairYesHigh: Number(fairYesHigh.toFixed(6)),
				},
			};
		}

		const sellShares = floorShares(input.heldShares);
		if (sellShares < minOrderShares - EPS) {
			const cancellations = cancelOrders(openSorted, "already_entered_holding");
			return {
				status: cancellations.length > 0 ? "ready" : "skipped",
				reason: "already_entered_holding",
				orders: [],
				cancellations,
				diagnostics: {
					detail: "dust_position_hold",
					heldShares: input.heldShares,
					minOrderShares,
				},
			};
		}

		const exitBook = isYes ? input.yesBook : input.noBook;
		const exitBookObsMs = isYes
			? input.yesBookObservedAtMs
			: input.noBookObservedAtMs;
		if (
			exitBook === null ||
			!isFreshTimestamp(input.nowMs, exitBookObsMs, config.maxFeedAgeSec)
		) {
			return {
				status: "blocked",
				reason: "book_stale",
				orders: [],
				cancellations: cancelOrders(residualBuys, "already_entered_holding"),
				diagnostics: {
					detail: "exit_book_missing_or_stale",
					outcome: exitOutcome,
					exitBookObsMs,
				},
			};
		}
		if (isMalformedBook(exitBook)) {
			return failCancelAll("blocked", "invalid_input", openSorted, {
				detail: "malformed_exit_book",
				outcome: exitOutcome,
			});
		}
		if (isOneSidedOrCrossedBook(exitBook)) {
			const cancellations = cancelOrders(
				residualBuys,
				"already_entered_holding",
			);
			return {
				status: cancellations.length > 0 ? "ready" : "skipped",
				reason: "book_one_sided",
				orders: [],
				cancellations,
				diagnostics: {
					detail: "exit_book_one_sided",
					outcome: exitOutcome,
					bestBid: exitBook.bestBid,
					bestAsk: exitBook.bestAsk,
				},
			};
		}

		const nativeFair = isYes ? fairYesMid : 1 - fairYesMid;
		const mid = (exitBook.bestBid + exitBook.bestAsk) / 2;
		const targetTicks = Math.max(
			priceToFloorTicks(mid, scale),
			priceToFloorTicks(nativeFair, scale),
		);
		const bidPlusOneTick = priceToFloorTicks(exitBook.bestBid, scale) + 1;
		const limTicks = Math.max(targetTicks, bidPlusOneTick);
		if (limTicks >= scale || exitBook.bestBid >= 1 - tick - EPS) {
			const cancellations = cancelOrders(openSorted, "already_entered_holding");
			return {
				status: cancellations.length > 0 ? "ready" : "skipped",
				reason: "already_entered_holding",
				orders: [],
				cancellations,
				diagnostics: {
					detail: "exit_price_at_or_above_one_skipped",
					outcome: exitOutcome,
					bestBid: exitBook.bestBid,
				},
			};
		}

		const limitPrice = ticksToPrice(limTicks, scale);
		const staleSells = restingSells.filter(
			(order) =>
				order.tokenId !== exitTokenId ||
				Math.abs(order.price - limitPrice) > EPS ||
				Math.abs(order.shares - sellShares) > EPS ||
				input.nowMs - order.placedAtMs > config.maxQuoteHoldSec * 1_000,
		);
		const cancellations: MacroParityCancellation[] = [
			...cancelOrders(residualBuys, "already_entered_holding"),
			...cancelOrders(staleSells, "exit_quote_placed"),
		].sort((a, b) => compareOrderIds(a.orderId, b.orderId));

		return {
			status: "ready",
			reason: "exit_quote_placed",
			orders: [
				{
					tokenId: exitTokenId,
					outcome: exitOutcome,
					side: "SELL",
					sizeUsdc: roundUsdc(sellShares * limitPrice),
					shares: sellShares,
					limitPrice,
					positionBranch: isYes ? "exit_yes" : "exit_no",
				},
			],
			cancellations,
			diagnostics: {
				outcome: exitOutcome,
				fairYesLow: Number(fairYesLow.toFixed(6)),
				fairYesHigh: Number(fairYesHigh.toFixed(6)),
				limitPrice,
				shares: sellShares,
				tickSize: tick,
				scale,
			},
		};
	}

	// (g) Flat -> book freshness, shape, spread checks.
	if (
		input.yesBook === null ||
		input.noBook === null ||
		!isFreshTimestamp(
			input.nowMs,
			input.yesBookObservedAtMs,
			config.maxFeedAgeSec,
		) ||
		!isFreshTimestamp(
			input.nowMs,
			input.noBookObservedAtMs,
			config.maxFeedAgeSec,
		)
	) {
		return failCancelAll("blocked", "book_stale", openSorted, {
			yesBookObservedAtMs: input.yesBookObservedAtMs,
			noBookObservedAtMs: input.noBookObservedAtMs,
			maxFeedAgeSec: config.maxFeedAgeSec,
		});
	}
	if (isMalformedBook(input.yesBook) || isMalformedBook(input.noBook)) {
		return failCancelAll("blocked", "invalid_input", openSorted, {
			detail: "malformed_entry_book",
		});
	}
	if (
		isOneSidedOrCrossedBook(input.yesBook) ||
		isOneSidedOrCrossedBook(input.noBook)
	) {
		return failCancelAll("skipped", "book_one_sided", openSorted, {
			yesBestBid: input.yesBook.bestBid,
			yesBestAsk: input.yesBook.bestAsk,
			noBestBid: input.noBook.bestBid,
			noBestAsk: input.noBook.bestAsk,
		});
	}

	const yesSpread = input.yesBook.bestAsk - input.yesBook.bestBid;
	const noSpread = input.noBook.bestAsk - input.noBook.bestBid;
	const maxPolySpread = config.maxPolySpreadCents / 100;
	const yesTight = yesSpread <= maxPolySpread + EPS;
	const noTight = noSpread <= maxPolySpread + EPS;
	const anyAllowedSideTight =
		(config.allowYesEntry && yesTight) || (config.allowNoEntry && noTight);
	if ((config.allowYesEntry || config.allowNoEntry) && !anyAllowedSideTight) {
		return failCancelAll("skipped", "book_spread_too_wide", openSorted, {
			yesSpreadCents: Number((yesSpread * 100).toFixed(3)),
			noSpreadCents: Number((noSpread * 100).toFixed(3)),
			maxPolySpreadCents: config.maxPolySpreadCents,
		});
	}

	const minEdge = config.minEdgeCents / 100;
	const cancelEdge = config.cancelEdgeCents / 100;

	const effectiveYesAsk = Math.min(
		input.yesBook.bestAsk,
		1 - input.noBook.bestBid,
	);
	const effectiveNoAsk = Math.min(
		input.noBook.bestAsk,
		1 - input.yesBook.bestBid,
	);

	const staleDynamicOrders = (orders: readonly MacroParityOpenOrder[]) => {
		if (config.executionMode === "diagnostic_cross") return orders;
		return orders.filter((order) => {
			if (order.side !== "BUY") return true;
			if (input.nowMs - order.placedAtMs > config.maxQuoteHoldSec * 1_000) {
				return true;
			}
			if (
				order.price < config.minEntryPrice - EPS ||
				order.price > config.maxEntryPrice + EPS ||
				order.price >= HARD_UPPER_TAIL_BAN_PRICE - EPS
			) {
				return true;
			}
			if (order.tokenId === input.yesTokenId) {
				if (!config.allowYesEntry) return true;
				if (order.price >= effectiveYesAsk - EPS) {
					return true;
				}
				return fairYesLow - order.price < cancelEdge - EPS;
			}
			if (order.tokenId === input.noTokenId) {
				if (!config.allowNoEntry) return true;
				if (order.price >= effectiveNoAsk - EPS) {
					return true;
				}
				return fairNoLow - order.price < cancelEdge - EPS;
			}
			return true;
		});
	};

	type EntryCandidate = {
		readonly outcome: "YES" | "NO";
		readonly tokenId: string;
		readonly limitPrice: number;
		readonly netEdge: number;
		readonly feePerShare: number;
		readonly topAskShares: number | null;
		readonly positionBranch: "entry_yes" | "entry_no";
	};

	const candidates: EntryCandidate[] = [];
	let edgePassedButOutOfBand = false;
	let edgePassedButThinBook = false;

	const inPriceBand = (ticks: number, price: number): boolean =>
		ticks > 0 &&
		ticks < scale &&
		price >= config.minEntryPrice - EPS &&
		price <= config.maxEntryPrice + EPS &&
		price < HARD_UPPER_TAIL_BAN_PRICE - EPS;

	if (config.executionMode === "maker_only") {
		if (config.allowYesEntry && yesTight) {
			const bidFloorTicks = priceToFloorTicks(input.yesBook.bestBid, scale);
			const bidFloor = ticksToPrice(bidFloorTicks, scale);
			if (fairYesLow - bidFloor >= minEdge - EPS) {
				const limYTicks = Math.min(
					bidFloorTicks,
					priceToFloorTicks(fairYesLow - minEdge, scale),
					priceToCeilTicks(effectiveYesAsk, scale) - 1,
				);
				const limY = ticksToPrice(limYTicks, scale);
				if (inPriceBand(limYTicks, limY)) {
					candidates.push({
						outcome: "YES",
						tokenId: input.yesTokenId,
						limitPrice: limY,
						netEdge: fairYesLow - limY,
						feePerShare: 0,
						topAskShares: null,
						positionBranch: "entry_yes",
					});
				} else {
					edgePassedButOutOfBand = true;
				}
			}
		}
		if (config.allowNoEntry && noTight) {
			const bidFloorTicks = priceToFloorTicks(input.noBook.bestBid, scale);
			const bidFloor = ticksToPrice(bidFloorTicks, scale);
			if (fairNoLow - bidFloor >= minEdge - EPS) {
				const limNTicks = Math.min(
					bidFloorTicks,
					priceToFloorTicks(fairNoLow - minEdge, scale),
					priceToCeilTicks(effectiveNoAsk, scale) - 1,
				);
				const limN = ticksToPrice(limNTicks, scale);
				if (inPriceBand(limNTicks, limN)) {
					candidates.push({
						outcome: "NO",
						tokenId: input.noTokenId,
						limitPrice: limN,
						netEdge: fairNoLow - limN,
						feePerShare: 0,
						topAskShares: null,
						positionBranch: "entry_no",
					});
				} else {
					edgePassedButOutOfBand = true;
				}
			}
		}
	} else {
		const slippage = config.crossSlippageCents / 100;
		const fd = input.feeDescriptor as MacroParityFeeDescriptor;
		if (config.allowYesEntry && yesTight) {
			const limYTicks = Math.min(
				scale - 1,
				priceToCeilTicks(
					Math.min(0.999, input.yesBook.bestAsk + slippage),
					scale,
				),
			);
			const limY = ticksToPrice(limYTicks, scale);
			const feePerShare = takerFeePerShare(limY, fd);
			const netEdge = fairYesLow - limY - feePerShare;
			if (netEdge >= minEdge - EPS) {
				if (!inPriceBand(limYTicks, limY)) {
					edgePassedButOutOfBand = true;
				} else {
					const topShares = input.yesBook.bestAskShares;
					if (
						topShares === undefined ||
						topShares === null ||
						!Number.isFinite(topShares) ||
						topShares < config.minTopBookShares - EPS
					) {
						edgePassedButThinBook = true;
					} else {
						candidates.push({
							outcome: "YES",
							tokenId: input.yesTokenId,
							limitPrice: limY,
							netEdge,
							feePerShare,
							topAskShares: topShares,
							positionBranch: "entry_yes",
						});
					}
				}
			}
		}
		if (config.allowNoEntry && noTight) {
			const limNTicks = Math.min(
				scale - 1,
				priceToCeilTicks(
					Math.min(0.999, input.noBook.bestAsk + slippage),
					scale,
				),
			);
			const limN = ticksToPrice(limNTicks, scale);
			const feePerShare = takerFeePerShare(limN, fd);
			const netEdge = fairNoLow - limN - feePerShare;
			if (netEdge >= minEdge - EPS) {
				if (!inPriceBand(limNTicks, limN)) {
					edgePassedButOutOfBand = true;
				} else {
					const topShares = input.noBook.bestAskShares;
					if (
						topShares === undefined ||
						topShares === null ||
						!Number.isFinite(topShares) ||
						topShares < config.minTopBookShares - EPS
					) {
						edgePassedButThinBook = true;
					} else {
						candidates.push({
							outcome: "NO",
							tokenId: input.noTokenId,
							limitPrice: limN,
							netEdge,
							feePerShare,
							topAskShares: topShares,
							positionBranch: "entry_no",
						});
					}
				}
			}
		}
	}

	const baseDiagnostics = {
		executionMode: config.executionMode,
		useConservativeKalshiBounds: config.useConservativeKalshiBounds,
		fairYesLow: Number(fairYesLow.toFixed(6)),
		fairYesHigh: Number(fairYesHigh.toFixed(6)),
		fairYesMid: Number(fairYesMid.toFixed(6)),
		maxKalshiStrikeSpreadCents: Number(maxKalshiSpdCents.toFixed(3)),
		pavViolations: built.violations,
		minEdgeCents: config.minEdgeCents,
		cancelEdgeCents: config.cancelEdgeCents,
	};

	if (candidates.length === 0) {
		const toCancel = staleDynamicOrders(openSorted);
		if (toCancel.length > 0) {
			return {
				status: "ready",
				reason: "cancel_open_orders",
				orders: [],
				cancellations: cancelOrders(toCancel, "cancel_open_orders"),
				diagnostics: {
					...baseDiagnostics,
					canceledCount: toCancel.length,
				},
			};
		}
		const reason: MacroParityReason = edgePassedButOutOfBand
			? "price_out_of_band"
			: edgePassedButThinBook
				? "insufficient_top_book"
				: "no_edge";
		return {
			status: "skipped",
			reason,
			orders: [],
			cancellations: [],
			diagnostics: {
				...baseDiagnostics,
				keptOpenOrders: openSorted.length,
			},
		};
	}

	candidates.sort((a, b) => {
		if (Math.abs(b.netEdge - a.netEdge) > EPS) return b.netEdge - a.netEdge;
		return a.outcome === "YES" ? -1 : b.outcome === "YES" ? 1 : 0;
	});
	const best = candidates[0] as EntryCandidate;

	if (
		input.slotCapacityUsd === null ||
		!Number.isFinite(input.slotCapacityUsd) ||
		input.slotCapacityUsd <= 0
	) {
		return failCancelAll("skipped", "insufficient_slot_capacity", openSorted, {
			...baseDiagnostics,
			slotCapacityUsd: input.slotCapacityUsd,
			limitPrice: best.limitPrice,
		});
	}

	if (
		best.topAskShares !== null &&
		floorShares(best.topAskShares) < minOrderShares - EPS
	) {
		return failCancelAll("skipped", "insufficient_top_book", openSorted, {
			...baseDiagnostics,
			topAskShares: best.topAskShares,
			minOrderShares,
		});
	}

	const effectiveCostPerShare = best.limitPrice + best.feePerShare;
	const capacityShares = floorShares(
		input.slotCapacityUsd / effectiveCostPerShare,
	);
	const shares =
		best.topAskShares !== null
			? Math.min(
					config.sizeShares,
					floorShares(best.topAskShares),
					capacityShares,
				)
			: Math.min(config.sizeShares, capacityShares);

	if (!Number.isFinite(shares) || shares < minOrderShares - EPS) {
		return failCancelAll("skipped", "insufficient_slot_capacity", openSorted, {
			...baseDiagnostics,
			slotCapacityUsd: input.slotCapacityUsd,
			limitPrice: best.limitPrice,
			feePerShare: best.feePerShare,
			shares,
			minOrderShares,
		});
	}

	const actionReason: MacroParityReason =
		config.executionMode === "diagnostic_cross"
			? "cross_order_placed"
			: "entry_quote_placed";
	const cancelSet = new Set(
		staleDynamicOrders(openSorted).map((order) => order.orderId),
	);
	const cancellations: MacroParityCancellation[] = openSorted
		.filter(
			(order) =>
				config.executionMode === "diagnostic_cross" ||
				cancelSet.has(order.orderId) ||
				order.side !== "BUY" ||
				order.tokenId !== best.tokenId ||
				Math.abs(order.price - best.limitPrice) > EPS ||
				Math.abs(order.shares - shares) > EPS,
		)
		.map((order) => ({
			orderId: order.orderId,
			reason:
				cancelSet.has(order.orderId) &&
				config.executionMode !== "diagnostic_cross"
					? "cancel_open_orders"
					: actionReason,
			tokenId: order.tokenId,
		}));

	return {
		status: "ready",
		reason: actionReason,
		orders: [
			{
				tokenId: best.tokenId,
				outcome: best.outcome,
				side: "BUY",
				sizeUsdc: roundUsdc(shares * best.limitPrice),
				shares,
				limitPrice: best.limitPrice,
				positionBranch: best.positionBranch,
			},
		],
		cancellations,
		diagnostics: {
			...baseDiagnostics,
			outcome: best.outcome,
			netEdgeCents: Number((best.netEdge * 100).toFixed(3)),
			feePerShare: best.feePerShare,
			limitPrice: best.limitPrice,
			shares,
			tickSize: tick,
			scale,
		},
	};
}
