// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/weather-metar-lock-planner`
 * Purpose: Pure, zero-I/O prototype planner mirroring `poly-algorithm-contract`
 *   for routine-METAR post-observation weather bracket locks (`spike.5047`).
 *   Separates stable market/observation facts from per-run observation timestamps
 *   and enforces hard upper-tail bans (`>= 0.96`), crowd-agreement lower floors
 *   (`< 0.87`), fresh-lock entry windows, falling-knife blocking, and
 *   cancel-on-rewarm safety.
 * Scope: Pure TypeScript only. Imports only `node:crypto` (`createHash`) and
 *   `zod`. Zero filesystem, network, env, logging, or clock calls.
 * Invariants:
 *   - SAME_INPUT_SAME_OUTPUT — deterministic hashing and pure planning.
 *   - UNKNOWN_IS_UNAVAILABLE — missing/stale/invalid facts fail closed.
 *   - HARD_UPPER_TAIL_BAN — prices `>= 0.96` are always refused.
 *   - MAKER_POST_ONLY — `maker_only` mode never emits crossing prices.
 *   - ROUTINE_METAR_ONLY — `SPECI` records never trigger orders.
 * Links: https://poly.cognidao.org/work/items/spike.5047,
 *   https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   https://poly.cognidao.org/knowledge/poly-naming-structure-standard
 * @internal
 */

import { createHash } from "node:crypto";
import { z } from "zod";

export const METAR_LOCK_ALGORITHM_ID = "poly.metar-lock.prototype" as const;
export const METAR_LOCK_CODE_VERSION = "metar-lock/routine-post-peak" as const;
export const METAR_LOCK_INPUT_CONTRACT = "metar-lock-input-contract" as const;
export const METAR_LOCK_CONFIG_CONTRACT = "metar-lock-config-contract" as const;

export const HARD_UPPER_TAIL_BAN_PRICE = 0.96;
const EPS = 1e-9;

export const METAR_LOCK_REASONS = [
	"lock_quote_placed",
	"rewarm_cancel",
	"lock_expired_cancel",
	"no_lock_signal",
	"price_below_crowd_floor",
	"price_banned_upper_tail",
	"lock_window_expired",
	"falling_knife_blocked",
	"would_cross_book",
	"already_placed",
	"market_cap_reached",
	"below_min_order",
	"stale_metar_fact",
	"stale_book_fact",
	"pending_dispute_review",
	"invalid_input",
] as const;

export type MetarLockReason = (typeof METAR_LOCK_REASONS)[number];

export type MetarLockDecisionClass = "acting" | "expected_hold" | "failure";

export const METAR_LOCK_REASON_CLASSES: Readonly<
	Record<MetarLockReason, MetarLockDecisionClass>
> = Object.freeze({
	lock_quote_placed: "acting",
	rewarm_cancel: "acting",
	lock_expired_cancel: "acting",
	no_lock_signal: "expected_hold",
	price_below_crowd_floor: "expected_hold",
	price_banned_upper_tail: "expected_hold",
	lock_window_expired: "expected_hold",
	falling_knife_blocked: "expected_hold",
	would_cross_book: "expected_hold",
	already_placed: "expected_hold",
	market_cap_reached: "expected_hold",
	below_min_order: "expected_hold",
	stale_metar_fact: "failure",
	stale_book_fact: "failure",
	pending_dispute_review: "failure",
	invalid_input: "failure",
});

export type MetarLockSignalKind =
	| "eliminated_no"
	| "post_peak_above_no"
	| "post_peak_winner_yes"
	| "none";

export const MetarLockConfigSchema = z
	.object({
		executionMode: z
			.enum(["maker_only", "diagnostic_cross"])
			.default("maker_only"),
		enableEliminatedNo: z.boolean().default(true),
		enablePostPeakAboveNo: z.boolean().default(true),
		enablePostPeakWinnerYes: z.boolean().default(true),
		postPeakMinLocalHour: z.number().finite().min(0).max(23).default(14),
		postPeakMinHoursSinceHigh: z.number().finite().min(0).max(12).default(1.5),
		postPeakMinDropC: z.number().finite().positive().default(1),
		postPeakMinDropF: z.number().finite().positive().default(2),
		postPeakAboveMargin: z.number().int().min(1).default(1),
		minEntryPrice: z.number().finite().min(0.5).max(0.95).default(0.87),
		maxEntryPrice: z
			.number()
			.finite()
			.gt(0.5)
			.lt(HARD_UPPER_TAIL_BAN_PRICE)
			.default(0.95),
		maxLockAgeSec: z.number().finite().positive().default(900),
		maxQuoteHoldSec: z.number().finite().positive().default(3600),
		maxMetarAgeSec: z.number().finite().positive().default(4200),
		maxBookAgeSec: z.number().finite().positive().default(30),
		sizeShares: z.number().finite().positive().default(20),
		marketCapUsd: z.number().finite().positive().default(50),
		makerTickOffset: z.number().int().min(0).max(5).default(0),
		crossSlippageCents: z.number().finite().min(0).max(10).default(2),
	})
	.strict()
	.superRefine((cfg, ctx) => {
		if (cfg.minEntryPrice >= cfg.maxEntryPrice) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["maxEntryPrice"],
				message: "maxEntryPrice must be strictly greater than minEntryPrice",
			});
		}
	});

export type MetarLockConfig = z.infer<typeof MetarLockConfigSchema>;

export const DEFAULT_METAR_LOCK_CONFIG: MetarLockConfig = Object.freeze({
	executionMode: "maker_only",
	enableEliminatedNo: true,
	enablePostPeakAboveNo: true,
	enablePostPeakWinnerYes: true,
	postPeakMinLocalHour: 14,
	postPeakMinHoursSinceHigh: 1.5,
	postPeakMinDropC: 1,
	postPeakMinDropF: 2,
	postPeakAboveMargin: 1,
	minEntryPrice: 0.87,
	maxEntryPrice: 0.95,
	maxLockAgeSec: 900,
	maxQuoteHoldSec: 3600,
	maxMetarAgeSec: 4200,
	maxBookAgeSec: 30,
	sizeShares: 20,
	marketCapUsd: 50,
	makerTickOffset: 0,
	crossSlippageCents: 2,
});

const finiteNumber = z.number().finite();
const nullableFinite = finiteNumber.nullable();

const BookTopSchema = z
	.object({
		bestBid: finiteNumber,
		bestAsk: finiteNumber,
		bidQueueAheadSh: finiteNumber.nonnegative().optional(),
	})
	.strict();

const OpenOrderSchema = z
	.object({
		orderId: z.string().min(1),
		tokenId: z.string().min(1),
		side: z.enum(["BUY", "SELL"]),
		price: finiteNumber.positive(),
		shares: finiteNumber.positive(),
		placedAtMs: finiteNumber,
	})
	.strict();

const MetarStateSchema = z
	.object({
		icao: z.string().min(4).max(4),
		metarType: z.enum(["METAR", "SPECI"]),
		observedHigh: finiteNumber,
		latestTemp: finiteNumber,
		observedHighAtMs: finiteNumber,
		lockActivatedAtMs: finiteNumber,
		lockInvalidated: z.boolean(),
		localHour: nullableFinite,
		routineObsCount: z.number().int().nonnegative(),
		observedAtMs: finiteNumber,
	})
	.strict();

export const MetarLockInputSchema = z
	.object({
		conditionId: z.string().min(1),
		eventSlug: z.string().min(1),
		bracketLabel: z.string().min(1),
		unit: z.enum(["C", "F"]),
		bracketMinInclusive: nullableFinite,
		bracketMaxInclusive: nullableFinite,
		yesTokenId: z.string().min(1),
		noTokenId: z.string().min(1),
		tickSize: nullableFinite,
		minOrderShares: nullableFinite,
		acceptingOrders: z.boolean(),
		pendingReview: z.boolean().nullable(),
		yesBook: BookTopSchema.nullable(),
		noBook: BookTopSchema.nullable(),
		bookObservedAtMs: nullableFinite,
		metar: MetarStateSchema.nullable(),
		heldCostUsdc: finiteNumber.nonnegative(),
		alreadyEntered: z.boolean(),
		openOrders: z.array(OpenOrderSchema),
		nowMs: finiteNumber,
		dayEndUtcMs: finiteNumber,
		priorPeakSidePrice: finiteNumber.nullable().optional(),
	})
	.strict();

export type MetarLockInput = z.infer<typeof MetarLockInputSchema>;
export type MetarLockBookTop = z.infer<typeof BookTopSchema>;
export type MetarLockOpenOrder = z.infer<typeof OpenOrderSchema>;
export type MetarLockMetarState = z.infer<typeof MetarStateSchema>;

export interface MetarLockCanonicalOrder {
	readonly market_id: string;
	readonly condition_id: string;
	readonly token_id: string;
	readonly outcome: "YES" | "NO";
	readonly side: "BUY";
	readonly size_usdc: number;
	readonly shares: number;
	readonly limit_price: number;
	readonly position_branch: Exclude<MetarLockSignalKind, "none">;
}

export interface MetarLockCancellation {
	readonly order_id: string;
	readonly reason: "rewarm_cancel" | "lock_expired_cancel";
	readonly condition_id: string;
	readonly token_id: string;
}

export interface MetarLockPlan {
	readonly status: "ready" | "skipped" | "blocked";
	readonly reason: MetarLockReason;
	readonly signalKind: MetarLockSignalKind;
	readonly orders: readonly MetarLockCanonicalOrder[];
	readonly cancellations: readonly MetarLockCancellation[];
	readonly diagnostics: Readonly<Record<string, unknown>>;
}

export interface MetarLockStableFacts {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly unit: "C" | "F";
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly acceptingOrders: boolean;
	readonly pendingReview: boolean | null;
	readonly heldCostUsdc: number;
	readonly alreadyEntered: boolean;
	readonly dayEndUtcMs: number;
	readonly priorPeakSidePrice: number | null;
	readonly metarCore: Readonly<{
		icao: string;
		metarType: "METAR" | "SPECI";
		observedHigh: number;
		latestTemp: number;
		observedHighAtMs: number;
		lockActivatedAtMs: number;
		lockInvalidated: boolean;
		localHour: number | null;
		routineObsCount: number;
	}> | null;
}

export interface MetarLockRunFacts {
	readonly nowMs: number;
	readonly bookObservedAtMs: number | null;
	readonly metarObservedAtMs: number | null;
	readonly yesBook: MetarLockBookTop | null;
	readonly noBook: MetarLockBookTop | null;
	readonly openOrders: readonly MetarLockOpenOrder[];
}

export interface MetarLockEvaluation {
	readonly lineage: {
		readonly algorithm_id: typeof METAR_LOCK_ALGORITHM_ID;
		readonly algorithm_version_id: `sha256:${string}`;
		readonly config_hash: `sha256:${string}`;
		readonly input_snapshot_id: `sha256:${string}`;
		readonly assignment_id: string;
		readonly correlation_id: string;
	};
	readonly inputSnapshot: {
		readonly input_snapshot_id: `sha256:${string}`;
		readonly algorithm_id: typeof METAR_LOCK_ALGORITHM_ID;
		readonly input_contract_version: typeof METAR_LOCK_INPUT_CONTRACT;
		readonly canonical_input: MetarLockStableFacts;
		readonly quality: Readonly<Record<string, unknown>>;
	};
	readonly runFacts: MetarLockRunFacts;
	readonly decision: MetarLockPlan;
}

function canonicalize(value: unknown): unknown {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((item) => canonicalize(item));
	const out: Record<string, unknown> = {};
	const keys = Object.keys(value as Record<string, unknown>).sort();
	for (const key of keys) {
		const entry = (value as Record<string, unknown>)[key];
		if (entry !== undefined) out[key] = canonicalize(entry);
	}
	return out;
}

export function hashCanonical(value: unknown): `sha256:${string}` {
	const encoded = JSON.stringify(canonicalize(value));
	return `sha256:${createHash("sha256").update(encoded).digest("hex")}`;
}

export function splitMetarLockInput(input: MetarLockInput): {
	readonly facts: MetarLockStableFacts;
	readonly runFacts: MetarLockRunFacts;
} {
	const facts: MetarLockStableFacts = {
		conditionId: input.conditionId,
		eventSlug: input.eventSlug,
		bracketLabel: input.bracketLabel,
		unit: input.unit,
		bracketMinInclusive: input.bracketMinInclusive,
		bracketMaxInclusive: input.bracketMaxInclusive,
		yesTokenId: input.yesTokenId,
		noTokenId: input.noTokenId,
		tickSize: input.tickSize,
		minOrderShares: input.minOrderShares,
		acceptingOrders: input.acceptingOrders,
		pendingReview: input.pendingReview,
		heldCostUsdc: input.heldCostUsdc,
		alreadyEntered: input.alreadyEntered,
		dayEndUtcMs: input.dayEndUtcMs,
		priorPeakSidePrice: input.priorPeakSidePrice ?? null,
		metarCore: input.metar
			? {
					icao: input.metar.icao,
					metarType: input.metar.metarType,
					observedHigh: input.metar.observedHigh,
					latestTemp: input.metar.latestTemp,
					observedHighAtMs: input.metar.observedHighAtMs,
					lockActivatedAtMs: input.metar.lockActivatedAtMs,
					lockInvalidated: input.metar.lockInvalidated,
					localHour: input.metar.localHour,
					routineObsCount: input.metar.routineObsCount,
				}
			: null,
	};
	const runFacts: MetarLockRunFacts = {
		nowMs: input.nowMs,
		bookObservedAtMs: input.bookObservedAtMs,
		metarObservedAtMs: input.metar ? input.metar.observedAtMs : null,
		yesBook: input.yesBook,
		noBook: input.noBook,
		openOrders: input.openOrders,
	};
	return { facts, runFacts };
}

export function joinMetarLockInput(
	facts: MetarLockStableFacts,
	runFacts: MetarLockRunFacts,
): MetarLockInput {
	return {
		conditionId: facts.conditionId,
		eventSlug: facts.eventSlug,
		bracketLabel: facts.bracketLabel,
		unit: facts.unit,
		bracketMinInclusive: facts.bracketMinInclusive,
		bracketMaxInclusive: facts.bracketMaxInclusive,
		yesTokenId: facts.yesTokenId,
		noTokenId: facts.noTokenId,
		tickSize: facts.tickSize,
		minOrderShares: facts.minOrderShares,
		acceptingOrders: facts.acceptingOrders,
		pendingReview: facts.pendingReview,
		heldCostUsdc: facts.heldCostUsdc,
		alreadyEntered: facts.alreadyEntered,
		dayEndUtcMs: facts.dayEndUtcMs,
		priorPeakSidePrice: facts.priorPeakSidePrice,
		nowMs: runFacts.nowMs,
		bookObservedAtMs: runFacts.bookObservedAtMs,
		yesBook: runFacts.yesBook,
		noBook: runFacts.noBook,
		openOrders: [...runFacts.openOrders],
		metar:
			facts.metarCore && runFacts.metarObservedAtMs !== null
				? {
						...facts.metarCore,
						observedAtMs: runFacts.metarObservedAtMs,
					}
				: null,
	};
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

/**
 * Exact integer tick floor for both `scale=100` (`tickSize=0.01`) and
 * `scale=1000` (`tickSize=0.001`), avoiding floating-point boundary drift.
 */
export function floorToTick(price: number, tickSize: number): number | null {
	const scale = tickScale(tickSize);
	if (scale === null || !Number.isFinite(price)) return null;
	const ticks = Math.floor(price * scale + EPS);
	return ticks / scale;
}

function roundUsdc(amount: number): number {
	return Math.round(amount * 100) / 100;
}

function bracketContains(
	minInclusive: number | null,
	maxInclusive: number | null,
	value: number,
): boolean {
	if (minInclusive !== null && value < minInclusive) return false;
	if (maxInclusive !== null && value > maxInclusive) return false;
	return true;
}

function validBookTop(book: MetarLockBookTop | null): book is MetarLockBookTop {
	return (
		book !== null &&
		Number.isFinite(book.bestBid) &&
		Number.isFinite(book.bestAsk) &&
		book.bestBid > 0 &&
		book.bestBid < 1 &&
		book.bestAsk > 0 &&
		book.bestAsk <= 1 &&
		book.bestAsk > book.bestBid + EPS
	);
}

function sortedOrders(
	orders: readonly MetarLockOpenOrder[],
): MetarLockOpenOrder[] {
	return orders
		.slice()
		.sort((a, b) =>
			a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
		);
}

export function planMetarLockOrders(args: {
	readonly input: unknown;
	readonly config: unknown;
}): MetarLockPlan {
	const parsedConfig = MetarLockConfigSchema.safeParse(args.config);
	const parsedInput = MetarLockInputSchema.safeParse(args.input);
	if (!parsedConfig.success || !parsedInput.success) {
		return {
			status: "blocked",
			reason: "invalid_input",
			signalKind: "none",
			orders: [],
			cancellations: [],
			diagnostics: {
				detail: !parsedConfig.success
					? "invalid_config_schema"
					: "invalid_input_schema",
			},
		};
	}

	const config = parsedConfig.data;
	const input = parsedInput.data;
	const skip = (
		status: "skipped" | "blocked",
		reason: MetarLockReason,
		signalKind: MetarLockSignalKind,
		diagnostics: Readonly<Record<string, unknown>> = {},
		cancellations: readonly MetarLockCancellation[] = [],
	): MetarLockPlan => ({
		status,
		reason,
		signalKind,
		orders: [],
		cancellations,
		diagnostics,
	});

	if (input.yesTokenId === input.noTokenId) {
		return skip("blocked", "invalid_input", "none", {
			detail: "identical_token_ids",
		});
	}
	if (input.tickSize === null || tickScale(input.tickSize) === null) {
		return skip("blocked", "invalid_input", "none", {
			detail: "invalid_tick_size",
		});
	}
	if (input.minOrderShares === null || input.minOrderShares <= 0) {
		return skip("blocked", "invalid_input", "none", {
			detail: "invalid_min_order_shares",
		});
	}
	if (input.pendingReview === true) {
		return skip("blocked", "pending_dispute_review", "none", {
			detail: "pending_review_true",
		});
	}
	if (input.metar === null) {
		return skip("blocked", "invalid_input", "none", {
			detail: "missing_metar",
		});
	}
	if (input.metar.metarType === "SPECI") {
		return skip("skipped", "no_lock_signal", "none", {
			detail: "speci_ignored",
		});
	}

	// Cancel-first handling on open resting orders runs before book freshness checks
	// so rewarm/expiration cancels never wait on quiet book ticks.
	const openSorted = sortedOrders(input.openOrders);
	if (input.metar.lockInvalidated && openSorted.length > 0) {
		const cancellations: MetarLockCancellation[] = openSorted.map((o) => ({
			order_id: o.orderId,
			reason: "rewarm_cancel",
			condition_id: input.conditionId,
			token_id: o.tokenId,
		}));
		return {
			status: "ready",
			reason: "rewarm_cancel",
			signalKind: "none",
			orders: [],
			cancellations,
			diagnostics: { canceledCount: cancellations.length },
		};
	}

	const expiredCancels: MetarLockCancellation[] = openSorted
		.filter((o) => input.nowMs - o.placedAtMs > config.maxQuoteHoldSec * 1_000)
		.map((o) => ({
			order_id: o.orderId,
			reason: "lock_expired_cancel",
			condition_id: input.conditionId,
			token_id: o.tokenId,
		}));
	if (expiredCancels.length > 0) {
		return {
			status: "ready",
			reason: "lock_expired_cancel",
			signalKind: "none",
			orders: [],
			cancellations: expiredCancels,
			diagnostics: { canceledCount: expiredCancels.length },
		};
	}

	const metarAgeSec = (input.nowMs - input.metar.observedAtMs) / 1_000;
	if (
		!Number.isFinite(metarAgeSec) ||
		metarAgeSec < 0 ||
		metarAgeSec > config.maxMetarAgeSec
	) {
		return skip("blocked", "stale_metar_fact", "none", {
			metarAgeSec: Number.isFinite(metarAgeSec)
				? Number(metarAgeSec.toFixed(1))
				: null,
		});
	}

	if (!input.acceptingOrders) {
		return skip("skipped", "no_lock_signal", "none", {
			detail: "not_accepting_orders",
		});
	}
	if (input.nowMs >= input.dayEndUtcMs) {
		return skip("skipped", "no_lock_signal", "none", {
			detail: "market_ended",
		});
	}

	if (input.bookObservedAtMs === null) {
		return skip("blocked", "invalid_input", "none", {
			detail: "missing_book_timestamp",
		});
	}
	const bookAgeSec = (input.nowMs - input.bookObservedAtMs) / 1_000;
	if (
		!Number.isFinite(bookAgeSec) ||
		bookAgeSec < 0 ||
		bookAgeSec > config.maxBookAgeSec
	) {
		return skip("blocked", "stale_book_fact", "none", {
			bookAgeSec: Number.isFinite(bookAgeSec)
				? Number(bookAgeSec.toFixed(1))
				: null,
		});
	}

	// Signal classification (priority: deterministic elimination -> post-peak NO -> post-peak YES)
	const metar = input.metar;
	const minDrop =
		input.unit === "C" ? config.postPeakMinDropC : config.postPeakMinDropF;
	const hoursSinceHigh =
		(metar.observedAtMs - metar.observedHighAtMs) / 3_600_000;
	const tempDrop = metar.observedHigh - metar.latestTemp;
	const postPeakCooling =
		!metar.lockInvalidated &&
		metar.localHour !== null &&
		metar.localHour >= config.postPeakMinLocalHour &&
		hoursSinceHigh >= config.postPeakMinHoursSinceHigh &&
		tempDrop >= minDrop;

	let signalKind: MetarLockSignalKind = "none";
	let targetSide: "YES" | "NO" | null = null;
	let isDeterministic = false;

	if (
		config.enableEliminatedNo &&
		input.bracketMaxInclusive !== null &&
		metar.routineObsCount >= 1 &&
		metar.observedHigh > input.bracketMaxInclusive
	) {
		signalKind = "eliminated_no";
		targetSide = "NO";
		isDeterministic = true;
	} else if (
		config.enablePostPeakAboveNo &&
		postPeakCooling &&
		input.bracketMinInclusive !== null &&
		input.bracketMinInclusive >= metar.observedHigh + config.postPeakAboveMargin
	) {
		signalKind = "post_peak_above_no";
		targetSide = "NO";
	} else if (
		config.enablePostPeakWinnerYes &&
		postPeakCooling &&
		bracketContains(
			input.bracketMinInclusive,
			input.bracketMaxInclusive,
			metar.observedHigh,
		)
	) {
		signalKind = "post_peak_winner_yes";
		targetSide = "YES";
	}

	if (signalKind === "none" || targetSide === null) {
		return skip("skipped", "no_lock_signal", "none", {
			observedHigh: metar.observedHigh,
			latestTemp: metar.latestTemp,
			localHour: metar.localHour,
			postPeakCooling,
		});
	}

	if (input.alreadyEntered) {
		return skip("skipped", "already_placed", signalKind);
	}

	const lockAgeSec = (input.nowMs - metar.lockActivatedAtMs) / 1_000;
	if (
		!Number.isFinite(lockAgeSec) ||
		lockAgeSec < 0 ||
		lockAgeSec > config.maxLockAgeSec
	) {
		return skip("skipped", "lock_window_expired", signalKind, {
			lockAgeSec: Number.isFinite(lockAgeSec)
				? Number(lockAgeSec.toFixed(1))
				: null,
			maxLockAgeSec: config.maxLockAgeSec,
		});
	}

	const targetBook = targetSide === "YES" ? input.yesBook : input.noBook;
	if (!validBookTop(targetBook)) {
		return skip("blocked", "invalid_input", signalKind, {
			detail: "invalid_target_book",
			targetSide,
		});
	}

	const refPrice =
		config.executionMode === "maker_only"
			? targetBook.bestBid
			: targetBook.bestAsk;

	if (
		refPrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS ||
		refPrice > config.maxEntryPrice + EPS
	) {
		return skip("skipped", "price_banned_upper_tail", signalKind, {
			targetSide,
			refPrice,
			maxEntryPrice: config.maxEntryPrice,
		});
	}

	if (
		!isDeterministic &&
		input.priorPeakSidePrice !== null &&
		input.priorPeakSidePrice !== undefined &&
		input.priorPeakSidePrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS
	) {
		return skip("skipped", "falling_knife_blocked", signalKind, {
			targetSide,
			refPrice,
			priorPeakSidePrice: input.priorPeakSidePrice,
		});
	}

	if (refPrice < config.minEntryPrice - EPS) {
		return skip("skipped", "price_below_crowd_floor", signalKind, {
			targetSide,
			refPrice,
			minEntryPrice: config.minEntryPrice,
		});
	}

	const tick = input.tickSize;
	let limitPrice: number | null = null;
	if (config.executionMode === "maker_only") {
		limitPrice = floorToTick(
			targetBook.bestBid - config.makerTickOffset * tick,
			tick,
		);
		if (limitPrice === null || limitPrice <= 0) {
			return skip("skipped", "would_cross_book", signalKind, {
				detail: "non_positive_limit",
			});
		}
		if (limitPrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS) {
			return skip("skipped", "price_banned_upper_tail", signalKind, {
				limitPrice,
			});
		}
		if (limitPrice >= targetBook.bestAsk - EPS) {
			return skip("skipped", "would_cross_book", signalKind, {
				limitPrice,
				bestAsk: targetBook.bestAsk,
			});
		}
	} else {
		const rawCross = Math.min(
			config.maxEntryPrice,
			targetBook.bestAsk + config.crossSlippageCents / 100,
		);
		limitPrice = floorToTick(rawCross, tick);
		if (limitPrice === null || limitPrice <= 0) {
			return skip("blocked", "invalid_input", signalKind, {
				detail: "invalid_cross_limit",
			});
		}
		if (limitPrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS) {
			return skip("skipped", "price_banned_upper_tail", signalKind, {
				limitPrice,
			});
		}
	}

	const remainingCap = config.marketCapUsd - input.heldCostUsdc;
	if (remainingCap <= EPS) {
		return skip("skipped", "market_cap_reached", signalKind, {
			heldCostUsdc: input.heldCostUsdc,
			marketCapUsd: config.marketCapUsd,
		});
	}
	const capShares = Math.floor((remainingCap / limitPrice) * 100 + EPS) / 100;
	const shares = Math.min(config.sizeShares, capShares);
	if (shares < input.minOrderShares - EPS) {
		return skip("skipped", "below_min_order", signalKind, {
			shares,
			minOrderShares: input.minOrderShares,
			remainingCap: roundUsdc(remainingCap),
		});
	}

	const tokenId = targetSide === "YES" ? input.yesTokenId : input.noTokenId;
	const order: MetarLockCanonicalOrder = {
		market_id: `prediction-market:polymarket:${input.conditionId}`,
		condition_id: input.conditionId,
		token_id: tokenId,
		outcome: targetSide,
		side: "BUY",
		size_usdc: roundUsdc(shares * limitPrice),
		shares,
		limit_price: limitPrice,
		position_branch: signalKind,
	};

	return {
		status: "ready",
		reason: "lock_quote_placed",
		signalKind,
		orders: [order],
		cancellations: [],
		diagnostics: {
			executionMode: config.executionMode,
			targetSide,
			isDeterministic,
			refPrice,
			limitPrice,
			tickSize: tick,
			lockAgeSec: Number(lockAgeSec.toFixed(1)),
			metarAgeSec: Number(metarAgeSec.toFixed(1)),
			bookAgeSec: Number(bookAgeSec.toFixed(1)),
			bidQueueAheadSh: targetBook.bidQueueAheadSh ?? null,
		},
	};
}

export function evaluateMetarLock(args: {
	readonly input: MetarLockInput;
	readonly config: MetarLockConfig;
	readonly assignmentId: string;
	readonly correlationId: string;
}): MetarLockEvaluation {
	const { facts, runFacts } = splitMetarLockInput(args.input);
	const inputSnapshotId = hashCanonical({
		algorithm_id: METAR_LOCK_ALGORITHM_ID,
		input_contract_version: METAR_LOCK_INPUT_CONTRACT,
		canonical_input: facts,
	});
	const configHash = hashCanonical({
		config_schema_version: METAR_LOCK_CONFIG_CONTRACT,
		config: args.config,
	});
	const algorithmVersionId = hashCanonical({
		algorithm_id: METAR_LOCK_ALGORITHM_ID,
		code_version: METAR_LOCK_CODE_VERSION,
		input_contract_version: METAR_LOCK_INPUT_CONTRACT,
		config_schema_version: METAR_LOCK_CONFIG_CONTRACT,
	});
	const joined = joinMetarLockInput(facts, runFacts);
	const decision = planMetarLockOrders({
		input: joined,
		config: args.config,
	});
	return {
		lineage: {
			algorithm_id: METAR_LOCK_ALGORITHM_ID,
			algorithm_version_id: algorithmVersionId,
			config_hash: configHash,
			input_snapshot_id: inputSnapshotId,
			assignment_id: args.assignmentId,
			correlation_id: args.correlationId,
		},
		inputSnapshot: {
			input_snapshot_id: inputSnapshotId,
			algorithm_id: METAR_LOCK_ALGORITHM_ID,
			input_contract_version: METAR_LOCK_INPUT_CONTRACT,
			canonical_input: facts,
			quality: {
				bookAgeSec:
					runFacts.bookObservedAtMs !== null
						? Number(
								((runFacts.nowMs - runFacts.bookObservedAtMs) / 1_000).toFixed(
									1,
								),
							)
						: null,
				metarAgeSec:
					runFacts.metarObservedAtMs !== null
						? Number(
								((runFacts.nowMs - runFacts.metarObservedAtMs) / 1_000).toFixed(
									1,
								),
							)
						: null,
			},
		},
		runFacts,
		decision,
	};
}
