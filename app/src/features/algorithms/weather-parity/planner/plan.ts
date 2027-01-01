// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/planner/plan`
 * Purpose: Pure, zero-I/O `$0`-fee `maker_only` planner for `poly.weather-parity`
 *   — prices US exact-ICAO daily weather brackets from a DEV-shifted continuous
 *   Kalshi CDF (`pStar`), enforces pre-lock cutoff, dispute/accepting cancels,
 *   symmetric 12h passive native-space exits, and exact integer tick parity at
 *   `scale=100` (`0.01`) and `scale=1000` (`0.001`).
 * Scope: Pure. Relative imports only. Zero external imports, zero clocks, zero
 *   taker mode, zero USD loss/capital caps (`ONE_CAP_LAYER`: caps live in `risk.*`).
 * Invariants:
 *   - SAME_INPUT_SAME_OUTPUT — deterministic evaluation and sorted output.
 *   - UNKNOWN_REFUSES — missing, malformed, or stale facts fail closed.
 *   - MAKER_POST_ONLY — never emits crossing BUY/SELL prices or `>= 1.00`.
 *   - HARD_UPPER_TAIL_BAN — entry prices `>= 0.96` are always refused.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077
 * @public
 */

import {
	buildKalshiCdf,
	findMatchedBracketHalfSpread,
	probShifted,
	type WeatherParityLadderBracket,
} from "./cdf-shift";

export const WEATHER_PARITY_ALGORITHM_ID = "poly.weather-parity" as const;
export const WEATHER_PARITY_CODE_VERSION =
	"weather-parity/kalshi-cdf-shift" as const;
export const WEATHER_PARITY_CONFIG_CONTRACT =
	"weather-parity-config-contract" as const;

export const HARD_UPPER_TAIL_BAN_PRICE = 0.96;
export const MAX_ENTRY_BOOK_SPREAD = 0.18;
export const MAX_LADDER_BRACKETS = 64;
export const MIN_WEATHER_PARITY_BID_DEPTH_SHARES = 25;

const EPS = 1e-9;
const ICAO_RE = /^[A-Z]{4}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const WEATHER_PARITY_REASONS = [
	"entry_quote_placed",
	"exit_quote_placed",
	"post_lock_window",
	"no_edge",
	"price_out_of_band",
	"insufficient_slot_capacity",
	"already_entered_holding",
	"exit_window_expired_hold",
	"book_one_sided",
	"invalid_input",
	"pending_dispute_review",
	"market_not_accepting",
	"reference_feed_missing",
	"reference_feed_stale",
	"reference_cdf_invalid",
	"book_stale",
] as const;

export type WeatherParityReason = (typeof WEATHER_PARITY_REASONS)[number];

export type WeatherParityTemperatureMode = "daily_high" | "daily_low";
export type WeatherParityConfigTemperatureMode =
	| "all"
	| WeatherParityTemperatureMode;

export interface WeatherParityConfig {
	readonly temperatureMode: WeatherParityConfigTemperatureMode;
	readonly highShiftF: number;
	readonly lowShiftF: number;
	readonly tailTauF: number;
	readonly minEdgeCents: number;
	readonly exitRequoteOffsetCents: number;
	readonly maxExitHoldSec: number;
	readonly highPreLockMaxLocalHour: number;
	readonly lowPreLockMaxLocalHour: number;
	readonly minEntryPrice: number;
	readonly maxEntryPrice: number;
	readonly maxFeedAgeSec: number;
	readonly maxQuoteHoldSec: number;
	readonly sizeShares: number;
	readonly allowYesEntry: boolean;
	readonly allowNoEntry: boolean;
	readonly enablePassiveExit: boolean;
}

export const DEFAULT_WEATHER_PARITY_CONFIG: WeatherParityConfig = Object.freeze(
	{
		temperatureMode: "all",
		highShiftF: 0.8,
		lowShiftF: -0.4,
		tailTauF: 1.5,
		minEdgeCents: 5,
		exitRequoteOffsetCents: 1,
		maxExitHoldSec: 43_200,
		highPreLockMaxLocalHour: 12,
		lowPreLockMaxLocalHour: 6,
		minEntryPrice: 0.05,
		maxEntryPrice: 0.95,
		maxFeedAgeSec: 600,
		maxQuoteHoldSec: 3_600,
		sizeShares: 20,
		allowYesEntry: true,
		allowNoEntry: true,
		enablePassiveExit: true,
	},
);

export interface WeatherParityBookTop {
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly bidQueueAheadSh?: number | undefined;
}

export interface WeatherParityOpenOrder {
	readonly orderId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly price: number;
	readonly shares: number;
	readonly placedAtMs: number;
}

export interface WeatherParityReferenceLadder {
	readonly stationIcao: string;
	readonly temperatureMode: WeatherParityTemperatureMode;
	readonly localDateIso: string;
	readonly unit: "F";
	readonly brackets: readonly WeatherParityLadderBracket[];
	readonly observedAtMs: number | null;
	readonly receiptAtMs: number | null;
}

export interface WeatherParityInput {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly stationIcao: string;
	readonly temperatureMode: WeatherParityTemperatureMode;
	readonly unit: "F";
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly preLockEndUtcMs: number;
	readonly referenceLadder: WeatherParityReferenceLadder | null;
	readonly heldTokenId: string | null;
	readonly heldShares: number;
	readonly yesShares: number;
	readonly noShares: number;
	readonly nowMs: number;
	readonly acceptingOrders: boolean;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly yesBook: WeatherParityBookTop | null;
	readonly noBook: WeatherParityBookTop | null;
	readonly yesBookObservedAtMs: number | null;
	readonly noBookObservedAtMs: number | null;
	readonly openOrders: readonly WeatherParityOpenOrder[];
	readonly firstEntryFilledAtMs: number | null;
	readonly slotCapacityUsd: number | null;
}

export interface WeatherParityDesiredOrder {
	readonly tokenId: string;
	readonly outcome: "YES" | "NO";
	readonly side: "BUY" | "SELL";
	readonly sizeUsdc: number;
	readonly shares: number;
	readonly limitPrice: number;
	readonly positionBranch: "entry_yes" | "entry_no" | "exit_yes" | "exit_no";
}

export interface WeatherParityCancellation {
	readonly orderId: string;
	readonly reason: WeatherParityReason;
	readonly tokenId: string;
}

export interface WeatherParityPlan {
	readonly status: "ready" | "skipped" | "blocked";
	readonly reason: WeatherParityReason;
	readonly orders: readonly WeatherParityDesiredOrder[];
	readonly cancellations: readonly WeatherParityCancellation[];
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
	orders: readonly WeatherParityOpenOrder[],
): WeatherParityOpenOrder[] {
	return [...orders].sort((a, b) => compareOrderIds(a.orderId, b.orderId));
}

function cancelOrders(
	orders: readonly WeatherParityOpenOrder[],
	reason: WeatherParityReason,
): WeatherParityCancellation[] {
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

function isMalformedBook(book: WeatherParityBookTop): boolean {
	return (
		!Number.isFinite(book.bestBid) ||
		!Number.isFinite(book.bestAsk) ||
		book.bestBid < 0 ||
		book.bestAsk > 1 ||
		(book.bidQueueAheadSh !== undefined &&
			(!Number.isFinite(book.bidQueueAheadSh) || book.bidQueueAheadSh < 0))
	);
}

function findPreservedThinBookBuyOrder(args: {
	readonly openSorted: readonly WeatherParityOpenOrder[];
	readonly tokenId: string;
	readonly limitPrice: number;
	readonly bestAsk: number;
	readonly nowMs: number;
	readonly slotCapacityUsd: number | null;
	readonly minOrderShares: number;
	readonly config: WeatherParityConfig;
}): WeatherParityOpenOrder | null {
	const {
		openSorted,
		tokenId,
		limitPrice,
		bestAsk,
		nowMs,
		slotCapacityUsd,
		minOrderShares,
		config,
	} = args;
	if (
		slotCapacityUsd === null ||
		!Number.isFinite(slotCapacityUsd) ||
		slotCapacityUsd <= 0
	) {
		return null;
	}
	const matches = openSorted.filter((o) => {
		if (o.side !== "BUY" || o.tokenId !== tokenId) return false;
		if (!(nowMs - o.placedAtMs <= config.maxQuoteHoldSec * 1_000)) return false;
		if (!Number.isFinite(o.price) || o.price <= 0) return false;
		if (o.price > limitPrice + EPS || o.price >= bestAsk - EPS) return false;
		if (
			o.price < config.minEntryPrice - EPS ||
			o.price > config.maxEntryPrice + EPS ||
			o.price >= HARD_UPPER_TAIL_BAN_PRICE - EPS
		) {
			return false;
		}
		const sharesAtOrder = Math.min(
			config.sizeShares,
			floorShares(slotCapacityUsd / o.price),
		);
		return (
			Number.isFinite(sharesAtOrder) &&
			sharesAtOrder >= minOrderShares - EPS &&
			Math.abs(o.shares - sharesAtOrder) <= EPS
		);
	});
	if (matches.length === 0) return null;
	matches.sort((a, b) => {
		if (Math.abs(b.price - a.price) > EPS) return b.price - a.price;
		return compareOrderIds(a.orderId, b.orderId);
	});
	return matches[0] as WeatherParityOpenOrder;
}

function isOneSidedOrCrossedBook(book: WeatherParityBookTop): boolean {
	return book.bestBid <= 0 || book.bestAsk >= 1 || book.bestBid >= book.bestAsk;
}

function isConfigValid(config: WeatherParityConfig): boolean {
	if (
		config.temperatureMode !== "all" &&
		config.temperatureMode !== "daily_high" &&
		config.temperatureMode !== "daily_low"
	) {
		return false;
	}
	return (
		Number.isFinite(config.highShiftF) &&
		Number.isFinite(config.lowShiftF) &&
		Number.isFinite(config.tailTauF) &&
		config.tailTauF > 0 &&
		Number.isFinite(config.minEdgeCents) &&
		config.minEdgeCents >= 0 &&
		Number.isFinite(config.exitRequoteOffsetCents) &&
		config.exitRequoteOffsetCents >= 0 &&
		Number.isFinite(config.maxExitHoldSec) &&
		config.maxExitHoldSec > 0 &&
		Number.isFinite(config.highPreLockMaxLocalHour) &&
		config.highPreLockMaxLocalHour >= 0 &&
		config.highPreLockMaxLocalHour <= 24 &&
		Number.isFinite(config.lowPreLockMaxLocalHour) &&
		config.lowPreLockMaxLocalHour >= 0 &&
		config.lowPreLockMaxLocalHour <= 24 &&
		Number.isFinite(config.minEntryPrice) &&
		config.minEntryPrice > 0 &&
		config.minEntryPrice <= 0.95 &&
		Number.isFinite(config.maxEntryPrice) &&
		config.maxEntryPrice > 0 &&
		config.maxEntryPrice < HARD_UPPER_TAIL_BAN_PRICE &&
		config.minEntryPrice < config.maxEntryPrice &&
		Number.isFinite(config.maxFeedAgeSec) &&
		config.maxFeedAgeSec > 0 &&
		Number.isFinite(config.maxQuoteHoldSec) &&
		config.maxQuoteHoldSec > 0 &&
		Number.isFinite(config.sizeShares) &&
		config.sizeShares > 0 &&
		typeof config.allowYesEntry === "boolean" &&
		typeof config.allowNoEntry === "boolean" &&
		typeof config.enablePassiveExit === "boolean"
	);
}

function failCancelAll(
	status: "blocked" | "skipped",
	reason: WeatherParityReason,
	openSorted: readonly WeatherParityOpenOrder[],
	diagnostics: Readonly<Record<string, unknown>> = {},
): WeatherParityPlan {
	return {
		status,
		reason,
		orders: [],
		cancellations: cancelOrders(openSorted, reason),
		diagnostics,
	};
}

function hasInvalidCoreInput(input: WeatherParityInput): string | null {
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
	if (!ICAO_RE.test(input.stationIcao)) return "invalid_station_icao";
	if (
		input.temperatureMode !== "daily_high" &&
		input.temperatureMode !== "daily_low"
	) {
		return "invalid_temperature_mode";
	}
	if (input.unit !== "F") return "invalid_unit";
	if (
		input.bracketMinInclusive === null &&
		input.bracketMaxInclusive === null
	) {
		return "missing_bracket_bounds";
	}
	if (
		(input.bracketMinInclusive !== null &&
			!Number.isFinite(input.bracketMinInclusive)) ||
		(input.bracketMaxInclusive !== null &&
			!Number.isFinite(input.bracketMaxInclusive))
	) {
		return "non_finite_bracket_bounds";
	}
	if (
		input.bracketMinInclusive !== null &&
		input.bracketMaxInclusive !== null &&
		input.bracketMaxInclusive < input.bracketMinInclusive
	) {
		return "inverted_bracket_bounds";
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
		!Number.isFinite(input.dayStartUtcMs) ||
		!Number.isFinite(input.dayEndUtcMs) ||
		!Number.isFinite(input.preLockEndUtcMs) ||
		input.dayEndUtcMs <= input.dayStartUtcMs ||
		input.preLockEndUtcMs < input.dayStartUtcMs ||
		input.preLockEndUtcMs > input.dayEndUtcMs
	) {
		return "invalid_clock_bounds";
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
 * Pure zero-I/O planner for `poly.weather-parity`. Evaluates state priority
 * `(a)..(e)` deterministically and never emits taker or crossing orders.
 */
export function planWeatherParityOrders(args: {
	readonly input: WeatherParityInput;
	readonly config: WeatherParityConfig;
}): WeatherParityPlan {
	const { input, config } = args;
	const openSorted = sortedOrders(input.openOrders);

	// (a) Invalid config/input or conflicting dual-side inventory -> cancel-all.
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

	// (c) Reference ladder presence, freshness, metadata consistency, and CDF validity -> cancel-all.
	const ladder = input.referenceLadder;
	if (ladder === null) {
		return failCancelAll("blocked", "reference_feed_missing", openSorted, {
			detail: "reference_ladder_null",
		});
	}
	if (
		!isFreshTimestamp(input.nowMs, ladder.observedAtMs, config.maxFeedAgeSec) ||
		!isFreshTimestamp(input.nowMs, ladder.receiptAtMs, config.maxFeedAgeSec)
	) {
		return failCancelAll("blocked", "reference_feed_stale", openSorted, {
			observedAtMs: ladder.observedAtMs,
			receiptAtMs: ladder.receiptAtMs,
			maxFeedAgeSec: config.maxFeedAgeSec,
		});
	}
	if (
		ladder.unit !== "F" ||
		ladder.stationIcao !== input.stationIcao ||
		ladder.temperatureMode !== input.temperatureMode ||
		(config.temperatureMode !== "all" &&
			config.temperatureMode !== input.temperatureMode) ||
		!ISO_DATE_RE.test(ladder.localDateIso) ||
		ladder.brackets.length > MAX_LADDER_BRACKETS
	) {
		return failCancelAll("blocked", "reference_cdf_invalid", openSorted, {
			detail: "reference_metadata_mismatch",
		});
	}
	const cdf = buildKalshiCdf({
		unit: ladder.unit,
		brackets: ladder.brackets,
		tailTauF: config.tailTauF,
	});
	if (cdf === null) {
		return failCancelAll("blocked", "reference_cdf_invalid", openSorted, {
			detail: "invalid_cdf_ladder",
		});
	}
	const deltaF =
		input.temperatureMode === "daily_high"
			? config.highShiftF
			: config.lowShiftF;
	const pStar = probShifted(
		cdf,
		input.bracketMinInclusive,
		input.bracketMaxInclusive,
		deltaF,
	);
	if (pStar === null) {
		return failCancelAll("blocked", "reference_cdf_invalid", openSorted, {
			detail: "invalid_target_prob",
		});
	}
	const halfSpread = findMatchedBracketHalfSpread(
		ladder.brackets,
		input.bracketMinInclusive,
		input.bracketMaxInclusive,
	);
	if (halfSpread === null) {
		return failCancelAll("blocked", "reference_cdf_invalid", openSorted, {
			detail: "missing_or_invalid_half_spread",
		});
	}

	// (d) Position held -> cancel residual BUYs; manage symmetric passive exit in native token space.
	if (input.heldShares > 0 && input.heldTokenId !== null) {
		const isYes = input.heldTokenId === input.yesTokenId;
		const exitTokenId = input.heldTokenId;
		const exitOutcome: "YES" | "NO" = isYes ? "YES" : "NO";
		const residualBuys = openSorted.filter((order) => order.side === "BUY");
		const restingSells = openSorted.filter((order) => order.side === "SELL");

		if (input.heldShares < minOrderShares - EPS) {
			const cancellations = cancelOrders(
				[...residualBuys, ...restingSells].sort((a, b) =>
					compareOrderIds(a.orderId, b.orderId),
				),
				"already_entered_holding",
			);
			return {
				status: cancellations.length > 0 ? "ready" : "skipped",
				reason: "already_entered_holding",
				orders: [],
				cancellations,
				diagnostics: {
					detail: "dust_position_hold",
					heldShares: input.heldShares,
					minOrderShares,
					pStar: Number(pStar.toFixed(6)),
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
			const cancellations = cancelOrders(
				residualBuys,
				"already_entered_holding",
			);
			return {
				status: "blocked",
				reason: "book_stale",
				orders: [],
				cancellations,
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

		if (
			input.firstEntryFilledAtMs === null ||
			!Number.isFinite(input.firstEntryFilledAtMs) ||
			input.firstEntryFilledAtMs > input.nowMs
		) {
			return failCancelAll("blocked", "invalid_input", openSorted, {
				detail: "missing_or_invalid_first_entry_filled_at",
				firstEntryFilledAtMs: input.firstEntryFilledAtMs,
			});
		}
		if (
			input.nowMs - input.firstEntryFilledAtMs >
			config.maxExitHoldSec * 1_000
		) {
			const cancellations = cancelOrders(
				openSorted,
				"exit_window_expired_hold",
			);
			return {
				status: cancellations.length > 0 ? "ready" : "skipped",
				reason: "exit_window_expired_hold",
				orders: [],
				cancellations,
				diagnostics: {
					heldAgeSec: Number(
						((input.nowMs - input.firstEntryFilledAtMs) / 1_000).toFixed(1),
					),
					maxExitHoldSec: config.maxExitHoldSec,
				},
			};
		}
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
					detail: "floored_exit_below_min_order",
					sellShares,
					minOrderShares,
				},
			};
		}

		const nativeFair = isYes ? pStar : 1 - pStar;
		const mid = (exitBook.bestBid + exitBook.bestAsk) / 2;
		const offset = config.exitRequoteOffsetCents / 100;
		const midTicks = priceToFloorTicks(mid, scale);
		const targetTicks =
			nativeFair > mid
				? Math.max(midTicks, priceToFloorTicks(nativeFair - offset, scale))
				: midTicks;
		const bidPlusOneTick = priceToFloorTicks(exitBook.bestBid, scale) + 1;
		const limTicks = Math.max(targetTicks, bidPlusOneTick);

		if (limTicks >= scale || exitBook.bestBid >= 1 - tick - EPS) {
			const cancellations = cancelOrders(
				[...residualBuys, ...restingSells].sort((a, b) =>
					compareOrderIds(a.orderId, b.orderId),
				),
				"already_entered_holding",
			);
			return {
				status: cancellations.length > 0 ? "ready" : "skipped",
				reason: "already_entered_holding",
				orders: [],
				cancellations,
				diagnostics: {
					detail: "exit_price_at_or_above_one_skipped",
					outcome: exitOutcome,
					bestBid: exitBook.bestBid,
					limTicks,
					scale,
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
		const cancellations: WeatherParityCancellation[] = [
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
				pStar: Number(pStar.toFixed(6)),
				nativeFair: Number(nativeFair.toFixed(6)),
				mid: Number(mid.toFixed(6)),
				limitPrice,
				shares: sellShares,
				tickSize: tick,
				scale,
			},
		};
	}

	// (e) Flat -> pre-lock cutoff, native YES/NO books, edge selection, slot capacity.
	if (
		input.nowMs >= input.dayEndUtcMs ||
		input.nowMs >= input.preLockEndUtcMs
	) {
		return failCancelAll("skipped", "post_lock_window", openSorted, {
			nowMs: input.nowMs,
			preLockEndUtcMs: input.preLockEndUtcMs,
			dayEndUtcMs: input.dayEndUtcMs,
		});
	}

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

	const kBid = Math.max(0, pStar - halfSpread);
	const kAsk = Math.min(1, pStar + halfSpread);
	const minEdge = config.minEdgeCents / 100;
	const yesSpread = input.yesBook.bestAsk - input.yesBook.bestBid;
	const noSpread = input.noBook.bestAsk - input.noBook.bestBid;
	const yesTight = yesSpread <= MAX_ENTRY_BOOK_SPREAD + EPS;
	const noTight = noSpread <= MAX_ENTRY_BOOK_SPREAD + EPS;

	type EntryCandidate = {
		readonly outcome: "YES" | "NO";
		readonly tokenId: string;
		readonly limitPrice: number;
		readonly netEdge: number;
		readonly midEdge: number;
		readonly positionBranch: "entry_yes" | "entry_no";
	};

	const anyAllowedSideTight =
		(config.allowYesEntry && yesTight) || (config.allowNoEntry && noTight);
	if ((config.allowYesEntry || config.allowNoEntry) && !anyAllowedSideTight) {
		return failCancelAll("skipped", "book_one_sided", openSorted, {
			detail: "entry_book_spread_exceeds_max",
			yesSpread: Number(yesSpread.toFixed(6)),
			noSpread: Number(noSpread.toFixed(6)),
			maxEntryBookSpread: MAX_ENTRY_BOOK_SPREAD,
		});
	}

	const requiredDepth = Math.max(
		minOrderShares,
		MIN_WEATHER_PARITY_BID_DEPTH_SHARES,
	);
	let edgePassedButOutOfBand = false;
	let filteredByThinDepth = false;
	const candidates: EntryCandidate[] = [];

	if (config.allowYesEntry && yesTight) {
		const yMid = (input.yesBook.bestBid + input.yesBook.bestAsk) / 2;
		const limYTicks = Math.min(
			priceToFloorTicks(yMid, scale),
			priceToFloorTicks(input.yesBook.bestBid, scale) + 1,
			priceToCeilTicks(input.yesBook.bestAsk, scale) - 1,
		);
		const limY = ticksToPrice(limYTicks, scale);
		const midEdge = kBid - yMid;
		const netEdge = kBid - limY;
		if (midEdge >= minEdge - EPS && netEdge >= minEdge - EPS) {
			const inBand =
				limYTicks > 0 &&
				limYTicks < scale &&
				limY >= config.minEntryPrice - EPS &&
				limY <= config.maxEntryPrice + EPS &&
				limY < HARD_UPPER_TAIL_BAN_PRICE - EPS;
			if (inBand) {
				if (
					input.yesBook.bidQueueAheadSh !== undefined &&
					input.yesBook.bidQueueAheadSh < requiredDepth - EPS
				) {
					const preserved = findPreservedThinBookBuyOrder({
						openSorted,
						tokenId: input.yesTokenId,
						limitPrice: limY,
						bestAsk: input.yesBook.bestAsk,
						nowMs: input.nowMs,
						slotCapacityUsd: input.slotCapacityUsd,
						minOrderShares,
						config,
					});
					if (preserved !== null) {
						candidates.push({
							outcome: "YES",
							tokenId: input.yesTokenId,
							limitPrice: preserved.price,
							netEdge: kBid - preserved.price,
							midEdge,
							positionBranch: "entry_yes",
						});
					} else {
						filteredByThinDepth = true;
					}
				} else {
					candidates.push({
						outcome: "YES",
						tokenId: input.yesTokenId,
						limitPrice: limY,
						netEdge,
						midEdge,
						positionBranch: "entry_yes",
					});
				}
			} else {
				edgePassedButOutOfBand = true;
			}
		}
	}

	if (config.allowNoEntry && noTight) {
		const nMid = (input.noBook.bestBid + input.noBook.bestAsk) / 2;
		const limNTicks = Math.min(
			priceToFloorTicks(nMid, scale),
			priceToFloorTicks(input.noBook.bestBid, scale) + 1,
			priceToCeilTicks(input.noBook.bestAsk, scale) - 1,
		);
		const limN = ticksToPrice(limNTicks, scale);
		const noFair = 1 - kAsk;
		const midEdge = noFair - nMid;
		const netEdge = noFair - limN;
		if (midEdge >= minEdge - EPS && netEdge >= minEdge - EPS) {
			const inBand =
				limNTicks > 0 &&
				limNTicks < scale &&
				limN >= config.minEntryPrice - EPS &&
				limN <= config.maxEntryPrice + EPS &&
				limN < HARD_UPPER_TAIL_BAN_PRICE - EPS;
			if (inBand) {
				if (
					input.noBook.bidQueueAheadSh !== undefined &&
					input.noBook.bidQueueAheadSh < requiredDepth - EPS
				) {
					const preserved = findPreservedThinBookBuyOrder({
						openSorted,
						tokenId: input.noTokenId,
						limitPrice: limN,
						bestAsk: input.noBook.bestAsk,
						nowMs: input.nowMs,
						slotCapacityUsd: input.slotCapacityUsd,
						minOrderShares,
						config,
					});
					if (preserved !== null) {
						candidates.push({
							outcome: "NO",
							tokenId: input.noTokenId,
							limitPrice: preserved.price,
							netEdge: noFair - preserved.price,
							midEdge,
							positionBranch: "entry_no",
						});
					} else {
						filteredByThinDepth = true;
					}
				} else {
					candidates.push({
						outcome: "NO",
						tokenId: input.noTokenId,
						limitPrice: limN,
						netEdge,
						midEdge,
						positionBranch: "entry_no",
					});
				}
			} else {
				edgePassedButOutOfBand = true;
			}
		}
	}

	if (candidates.length === 0) {
		if (filteredByThinDepth) {
			return failCancelAll("skipped", "book_one_sided", openSorted, {
				detail: "thin_bid_depth",
				requiredDepth,
				yesBidQueueAheadSh: input.yesBook.bidQueueAheadSh ?? null,
				noBidQueueAheadSh: input.noBook.bidQueueAheadSh ?? null,
			});
		}
		const reason: WeatherParityReason = edgePassedButOutOfBand
			? "price_out_of_band"
			: "no_edge";
		return failCancelAll("skipped", reason, openSorted, {
			pStar: Number(pStar.toFixed(6)),
			halfSpread: Number(halfSpread.toFixed(6)),
			minEdgeCents: config.minEdgeCents,
		});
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
			slotCapacityUsd: input.slotCapacityUsd,
			limitPrice: best.limitPrice,
		});
	}

	const shares = Math.min(
		config.sizeShares,
		floorShares(input.slotCapacityUsd / best.limitPrice),
	);
	if (!Number.isFinite(shares) || shares < minOrderShares - EPS) {
		return failCancelAll("skipped", "insufficient_slot_capacity", openSorted, {
			slotCapacityUsd: input.slotCapacityUsd,
			limitPrice: best.limitPrice,
			shares,
			minOrderShares,
		});
	}

	const staleOrders = openSorted.filter(
		(order) =>
			order.side !== "BUY" ||
			order.tokenId !== best.tokenId ||
			Math.abs(order.price - best.limitPrice) > EPS ||
			Math.abs(order.shares - shares) > EPS ||
			input.nowMs - order.placedAtMs > config.maxQuoteHoldSec * 1_000,
	);

	const bestBook = best.outcome === "YES" ? input.yesBook : input.noBook;
	return {
		status: "ready",
		reason: "entry_quote_placed",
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
		cancellations: cancelOrders(staleOrders, "entry_quote_placed"),
		diagnostics: {
			outcome: best.outcome,
			pStar: Number(pStar.toFixed(6)),
			halfSpread: Number(halfSpread.toFixed(6)),
			deltaF,
			netEdgeCents: Number((best.netEdge * 100).toFixed(3)),
			midEdgeCents: Number((best.midEdge * 100).toFixed(3)),
			limitPrice: best.limitPrice,
			shares,
			tickSize: tick,
			scale,
			...(bestBook.bidQueueAheadSh !== undefined
				? { bidQueueAheadSh: bestBook.bidQueueAheadSh }
				: {}),
		},
	};
}
