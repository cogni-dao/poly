// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/post-trough`
 * Purpose: Pure, zero-I/O morning post-trough planner for isolated `daily_low`
 *   airport-METAR temperature certainty locks (`story.5076`, `bug.5373`).
 *   Lives outside `planner/` so `daily_high` `METAR_LOCK_PLANNER_DIGEST` stays
 *   byte-identical. Derives `observedLow`, `lockActivatedAtMs`, and `recool_cancel`
 *   directly from raw bounded `metarObs[]`, `stationUtcOffsetMin`, and `nowMs`.
 * Scope: Pure. Relative `./planner/plan` imports only. Zero external imports,
 *   zero clocks, zero USD loss/capital caps (`ONE_CAP_LAYER`: caps belong in
 *   `risk.*`). Strictly `maker_only` (zero taker / `diagnostic_cross` path).
 * Invariants:
 *   - SAME_INPUT_SAME_OUTPUT — deterministic derivation and sorted output.
 *   - UNKNOWN_REFUSES — mismatched/missing `contractKind` or `eventSlug` fails
 *     closed with `contract_mode_mismatch`.
 *   - HARD_UPPER_TAIL_BAN — prices `>= 0.96` are always refused.
 *   - MAKER_POST_ONLY — never emits crossing bids.
 *   - ROUTINE_METAR_ONLY — `SPECI` records never trigger entries.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   https://poly.cognidao.org/knowledge/contributions/contrib-poly-flock-leader-conductor-34c245cc,
 *   work/items/story.5076, work/items/bug.5373
 * @public
 */

import {
	computeLocalHour,
	floorToTick,
	HARD_UPPER_TAIL_BAN_PRICE,
	MAX_BOOK_AGE_SEC,
	MAX_METAR_AGE_SEC,
	MAX_METAR_OBS_COUNT,
	type MetarLockBookTop,
	type MetarLockInput,
	type MetarLockObs,
	type MetarLockOpenOrder,
	type MetarLockTempUnit,
	MIN_MAKER_BID_DEPTH_SHARES,
} from "./planner/plan";

export const METAR_DAILY_LOW_CODE_VERSION =
	"metar-lock/routine-post-trough" as const;
export const METAR_DAILY_LOW_CONFIG_CONTRACT =
	"metar-daily-low-config-contract" as const;

const EPS = 1e-9;
const GLITCH_JUMP_TENTHS_C = 50;

const DAILY_LOW_TEMP_RE =
	/\b(?:lowest|minimum|min|coldest)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:low|min(?:imum)?)\s+temp(?:erature)?\b|\blow\s+temp(?:erature)?\b/;
const DAILY_HIGH_TEMP_RE =
	/\b(?:highest|maximum|max)\s+(?:daily\s+)?temp(?:erature)?\b|\bdaily\s+(?:high|max(?:imum)?)\s+temp(?:erature)?\b/;

export type MetarTemperatureMode = "daily_high" | "daily_low";

export const METAR_DAILY_LOW_REASONS = [
	"lock_quote_placed",
	"recool_cancel",
	"lock_expired_cancel",
	"no_lock_signal",
	"price_below_crowd_floor",
	"price_banned_upper_tail",
	"lock_window_expired",
	"would_cross_book",
	"already_placed",
	"below_min_order",
	"stale_metar_fact",
	"stale_book_fact",
	"pending_dispute_review",
	"invalid_input",
	"contract_mode_mismatch",
] as const;

export type MetarDailyLowReason = (typeof METAR_DAILY_LOW_REASONS)[number];

export type MetarDailyLowSignalKind =
	| "low_eliminated_no"
	| "low_post_trough_below_no"
	| "low_post_trough_winner_yes"
	| "none";

export interface MetarDailyLowConfig {
	readonly temperatureMode: "daily_low";
	readonly executionMode: "maker_only";
	readonly enableLowEliminatedNo: boolean;
	readonly enableLowPostTroughBelowNo: boolean;
	readonly enableLowPostTroughWinnerYes: boolean;
	readonly postTroughMinLocalHour: number;
	readonly postTroughMinHoursSinceLow: number;
	readonly postTroughMinRiseC: number;
	readonly postTroughMinRiseF: number;
	readonly postTroughBelowMargin: number;
	readonly minEntryPrice: number;
	readonly maxEntryPrice: number;
	readonly maxLockAgeSec: number;
	readonly maxQuoteHoldSec: number;
	readonly sizeShares: number;
}

export const DEFAULT_METAR_DAILY_LOW_CONFIG: MetarDailyLowConfig =
	Object.freeze({
		temperatureMode: "daily_low",
		executionMode: "maker_only",
		enableLowEliminatedNo: true,
		enableLowPostTroughBelowNo: true,
		enableLowPostTroughWinnerYes: true,
		postTroughMinLocalHour: 9,
		postTroughMinHoursSinceLow: 1.5,
		postTroughMinRiseC: 1,
		postTroughMinRiseF: 2,
		postTroughBelowMargin: 1,
		minEntryPrice: 0.87,
		maxEntryPrice: 0.95,
		maxLockAgeSec: 900,
		maxQuoteHoldSec: 3600,
		sizeShares: 5,
	});

export interface MetarDailyLowInput extends MetarLockInput {
	readonly contractKind?: MetarTemperatureMode | undefined;
	readonly yesBookObservedAtMs?: number | null | undefined;
	readonly noBookObservedAtMs?: number | null | undefined;
}

export interface MetarDailyLowDesiredOrder {
	readonly tokenId: string;
	readonly outcome: "YES" | "NO";
	readonly side: "BUY";
	readonly sizeUsdc: number;
	readonly shares: number;
	readonly limitPrice: number;
	readonly positionBranch: Exclude<MetarDailyLowSignalKind, "none">;
}

export interface MetarDailyLowCancellation {
	readonly orderId: string;
	readonly reason: "recool_cancel" | "lock_expired_cancel";
	readonly tokenId: string;
}

export interface MetarDailyLowPlan {
	readonly status: "ready" | "skipped" | "blocked";
	readonly reason: MetarDailyLowReason;
	readonly signalKind: MetarDailyLowSignalKind;
	readonly orders: readonly MetarDailyLowDesiredOrder[];
	readonly cancellations: readonly MetarDailyLowCancellation[];
	readonly diagnostics: Readonly<Record<string, unknown>>;
}

export interface MetarDailyLowDerivedState {
	readonly latestObsAtMs: number | null;
	readonly latestObsIsSpeci: boolean;
	readonly latestRoutineObsAtMs: number | null;
	readonly routineObsCount: number;
	readonly observedLow: number | null;
	readonly observedLowAtMs: number | null;
	readonly latestTemp: number | null;
	readonly localHour: number | null;
	readonly signalKind: MetarDailyLowSignalKind;
	readonly targetSide: "YES" | "NO" | null;
	readonly lockActivatedAtMs: number | null;
	readonly lockInvalidated: boolean;
}

function normalizeZero(n: number): number {
	return n === 0 ? 0 : n;
}

function isValidTickSize(tickSize: number): boolean {
	if (!Number.isFinite(tickSize) || tickSize <= 0 || tickSize > 0.1) {
		return false;
	}
	const scale = Math.round(1 / tickSize);
	if (!Number.isInteger(scale) || scale <= 0) return false;
	return Math.abs(scale * tickSize - 1) <= 1e-6;
}

/** Local parity copy of `plan.ts:228-234` (exact integer half-up-toward-+Infinity rounding). */
export function roundTenthsToWholeDailyLow(
	tenthsC: number,
	unit: MetarLockTempUnit,
): number {
	const intTenths = Math.trunc(tenthsC);
	if (unit === "C") {
		return normalizeZero(Math.floor((intTenths + 5) / 10));
	}
	return normalizeZero(Math.floor((intTenths * 9 + 1600 + 25) / 50));
}

/** Local parity copy of `plan.ts:236-238`. */
export function roundUsdcDailyLow(amount: number): number {
	return normalizeZero(Math.round(amount * 100) / 100);
}

/** Local parity copy of `plan.ts:240-248`. */
export function bracketContainsDailyLow(
	minInclusive: number | null,
	maxInclusive: number | null,
	value: number,
): boolean {
	if (minInclusive !== null && value < minInclusive) return false;
	if (maxInclusive !== null && value > maxInclusive) return false;
	return true;
}

/** Local parity copy of `plan.ts:250-261` with strict `< 1` upper ask bound. */
export function validBookTopDailyLow(
	book: MetarLockBookTop | null,
): book is MetarLockBookTop {
	return (
		book !== null &&
		Number.isFinite(book.bestBid) &&
		Number.isFinite(book.bestAsk) &&
		book.bestBid > 0 &&
		book.bestBid < 1 &&
		book.bestAsk > 0 &&
		book.bestAsk < 1 &&
		book.bestAsk > book.bestBid + EPS &&
		(book.bidQueueAheadSh === undefined ||
			(Number.isFinite(book.bidQueueAheadSh) && book.bidQueueAheadSh >= 0))
	);
}

/** Local parity copy of `plan.ts:263-271`. */
export function sortedOrdersDailyLow(
	orders: readonly MetarLockOpenOrder[],
): MetarLockOpenOrder[] {
	return orders
		.slice()
		.sort((a, b) =>
			a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
		);
}

function normalizeContractText(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/['’]+/g, "")
		.replace(/[-_]+/g, " ")
		.replace(/\s+/g, " ");
}

/** Local parity copy of `daily-high-guard.ts:108-130` for fail-closed slug checks inside `metar-lock/`. */
export function classifyDailyLowEventSlug(
	eventSlug: string,
): MetarTemperatureMode | "unknown" {
	const text = normalizeContractText(eventSlug);
	if (text.length === 0) return "unknown";
	const hasLow = DAILY_LOW_TEMP_RE.test(text);
	const hasHigh = DAILY_HIGH_TEMP_RE.test(text);
	if (hasLow && hasHigh) return "unknown";
	if (hasLow) return "daily_low";
	if (hasHigh) return "daily_high";
	return "unknown";
}

function targetSideOf(signal: MetarDailyLowSignalKind): "YES" | "NO" | null {
	if (signal === "low_eliminated_no" || signal === "low_post_trough_below_no") {
		return "NO";
	}
	if (signal === "low_post_trough_winner_yes") return "YES";
	return null;
}

function classifyCheckpointSignal(
	cp: {
		readonly obsAtMs: number;
		readonly localHour: number;
		readonly observedLow: number;
		readonly observedLowAtMs: number;
		readonly latestTemp: number;
		readonly routineObsCount: number;
	},
	input: MetarDailyLowInput,
	config: MetarDailyLowConfig,
): MetarDailyLowSignalKind {
	const minRise =
		input.unit === "C" ? config.postTroughMinRiseC : config.postTroughMinRiseF;
	const hoursSinceLow = Math.max(
		0,
		(cp.obsAtMs - cp.observedLowAtMs) / 3_600_000,
	);
	const tempRise = cp.latestTemp - cp.observedLow;
	const postTroughWarming =
		cp.localHour >= config.postTroughMinLocalHour &&
		hoursSinceLow >= config.postTroughMinHoursSinceLow &&
		tempRise >= minRise;

	if (
		config.enableLowEliminatedNo &&
		input.bracketMinInclusive !== null &&
		cp.routineObsCount >= 1 &&
		cp.observedLow < input.bracketMinInclusive
	) {
		return "low_eliminated_no";
	}
	if (
		config.enableLowPostTroughBelowNo &&
		postTroughWarming &&
		input.bracketMaxInclusive !== null &&
		input.bracketMaxInclusive <= cp.observedLow - config.postTroughBelowMargin
	) {
		return "low_post_trough_below_no";
	}
	if (
		config.enableLowPostTroughWinnerYes &&
		postTroughWarming &&
		bracketContainsDailyLow(
			input.bracketMinInclusive,
			input.bracketMaxInclusive,
			cp.observedLow,
		)
	) {
		return "low_post_trough_winner_yes";
	}
	return "none";
}

/**
 * Pure causal derivation of METAR daily low, morning post-trough lock
 * activation timestamp, and re-cool invalidation directly from raw bounded
 * `metarObs[]`. Mirrors the `>5.0°C` single-report glitch filter downward.
 */
export function deriveDailyLowState(
	input: MetarDailyLowInput,
	config: MetarDailyLowConfig,
): MetarDailyLowDerivedState {
	const canonicalObs: MetarLockObs[] = input.metarObs
		.slice()
		// Same-obsAtMs SPECI + routine tie-break: sort SPECI last so latestObsIsSpeci stays fail-safe.
		.sort(
			(a, b) =>
				a.obsAtMs - b.obsAtMs ||
				Number(a.isSpeci) - Number(b.isSpeci) ||
				b.tempC - a.tempC,
		);
	const latestAny = canonicalObs[canonicalObs.length - 1] ?? null;
	if (latestAny === null) {
		return {
			latestObsAtMs: null,
			latestObsIsSpeci: false,
			latestRoutineObsAtMs: null,
			routineObsCount: 0,
			observedLow: null,
			observedLowAtMs: null,
			latestTemp: null,
			localHour: null,
			signalKind: "none",
			targetSide: null,
			lockActivatedAtMs: null,
			lockInvalidated: input.openOrders.length > 0,
		};
	}

	// Deduplicate routine observations sharing the exact timestamp by keeping the higher temp (conservative mirror of daily_high).
	const byObsAtMs = new Map<number, number>();
	for (const obs of canonicalObs) {
		if (obs.isSpeci) continue;
		const tenthsC = normalizeZero(Math.round(obs.tempC * 10));
		const prev = byObsAtMs.get(obs.obsAtMs);
		if (prev === undefined || tenthsC > prev) {
			byObsAtMs.set(obs.obsAtMs, tenthsC);
		}
	}

	const routine = [...byObsAtMs.entries()]
		.map(([obsAtMs, tenthsC]) => ({ obsAtMs, tenthsC }))
		.sort((a, b) => a.obsAtMs - b.obsAtMs);

	if (routine.length === 0) {
		return {
			latestObsAtMs: latestAny.obsAtMs,
			latestObsIsSpeci: latestAny.isSpeci,
			latestRoutineObsAtMs: null,
			routineObsCount: 0,
			observedLow: null,
			observedLowAtMs: null,
			latestTemp: null,
			localHour: null,
			signalKind: "none",
			targetSide: null,
			lockActivatedAtMs: null,
			lockInvalidated: input.openOrders.length > 0,
		};
	}

	const checkpoints: Array<{
		readonly obsAtMs: number;
		readonly localHour: number;
		readonly observedLow: number;
		readonly observedLowAtMs: number;
		readonly latestTemp: number;
		readonly routineObsCount: number;
		readonly signalKind: MetarDailyLowSignalKind;
	}> = [];

	let hasAccepted = false;
	let acceptedLowTenthsC = 0;
	let acceptedLowObsAtMs = 0;
	let pendingDrop: {
		readonly obsAtMs: number;
		readonly tenthsC: number;
	} | null = null;
	let count = 0;

	for (const cur of routine) {
		if (pendingDrop !== null) {
			if (cur.tenthsC <= pendingDrop.tenthsC + GLITCH_JUMP_TENTHS_C) {
				if (!hasAccepted || pendingDrop.tenthsC < acceptedLowTenthsC) {
					acceptedLowTenthsC = pendingDrop.tenthsC;
					acceptedLowObsAtMs = pendingDrop.obsAtMs;
				}
				hasAccepted = true;
			}
			pendingDrop = null;
		}

		let acceptCur = false;
		if (!hasAccepted) {
			acceptCur = true;
		} else if (cur.tenthsC >= acceptedLowTenthsC - GLITCH_JUMP_TENTHS_C) {
			acceptCur = true;
		} else {
			pendingDrop = cur;
		}

		if (acceptCur) {
			if (!hasAccepted || cur.tenthsC < acceptedLowTenthsC) {
				acceptedLowTenthsC = cur.tenthsC;
				acceptedLowObsAtMs = cur.obsAtMs;
			}
			hasAccepted = true;
			count += 1;
		}

		if (!hasAccepted) continue;
		const localHour = computeLocalHour(cur.obsAtMs, input.stationUtcOffsetMin);
		const observedLow = roundTenthsToWholeDailyLow(
			acceptedLowTenthsC,
			input.unit,
		);
		const latestTemp = roundTenthsToWholeDailyLow(cur.tenthsC, input.unit);
		const base = {
			obsAtMs: cur.obsAtMs,
			localHour,
			observedLow,
			observedLowAtMs: acceptedLowObsAtMs,
			latestTemp,
			routineObsCount: count,
		};
		checkpoints.push({
			...base,
			signalKind: classifyCheckpointSignal(base, input, config),
		});
	}

	const latest = checkpoints[checkpoints.length - 1];
	if (!latest) {
		return {
			latestObsAtMs: latestAny.obsAtMs,
			latestObsIsSpeci: latestAny.isSpeci,
			latestRoutineObsAtMs: null,
			routineObsCount: 0,
			observedLow: null,
			observedLowAtMs: null,
			latestTemp: null,
			localHour: null,
			signalKind: "none",
			targetSide: null,
			lockActivatedAtMs: null,
			lockInvalidated: input.openOrders.length > 0,
		};
	}

	let lockActivatedAtMs: number | null = null;
	if (latest.signalKind !== "none") {
		lockActivatedAtMs = latest.obsAtMs;
		for (let i = checkpoints.length - 1; i >= 0; i -= 1) {
			const cp = checkpoints[i];
			if (cp && cp.signalKind === latest.signalKind) {
				lockActivatedAtMs = cp.obsAtMs;
			} else {
				break;
			}
		}
	}

	const targetSide = targetSideOf(latest.signalKind);
	const expectedTokenId =
		targetSide === "YES"
			? input.yesTokenId
			: targetSide === "NO"
				? input.noTokenId
				: null;
	const hadPriorLock = checkpoints
		.slice(0, -1)
		.some((cp) => cp.signalKind !== "none");
	const openOrderContradicted =
		expectedTokenId !== null &&
		input.openOrders.some((o) => o.tokenId !== expectedTokenId);
	const lockInvalidated =
		latest.signalKind === "none"
			? hadPriorLock || input.openOrders.length > 0
			: openOrderContradicted;

	return {
		latestObsAtMs: latestAny.obsAtMs,
		latestObsIsSpeci: latestAny.isSpeci,
		latestRoutineObsAtMs: latest.obsAtMs,
		routineObsCount: latest.routineObsCount,
		observedLow: latest.observedLow,
		observedLowAtMs: latest.observedLowAtMs,
		latestTemp: latest.latestTemp,
		localHour: latest.localHour,
		signalKind: latest.signalKind,
		targetSide,
		lockActivatedAtMs,
		lockInvalidated,
	};
}

function skipPlan(
	status: "skipped" | "blocked",
	reason: MetarDailyLowReason,
	signalKind: MetarDailyLowSignalKind,
	diagnostics: Readonly<Record<string, unknown>> = {},
	cancellations: readonly MetarDailyLowCancellation[] = [],
): MetarDailyLowPlan {
	return {
		status,
		reason,
		signalKind,
		orders: [],
		cancellations,
		diagnostics,
	};
}

function isDailyLowConfigValid(config: MetarDailyLowConfig): boolean {
	if (config.temperatureMode !== "daily_low") return false;
	if (config.executionMode !== "maker_only") return false;
	return (
		Number.isFinite(config.postTroughMinLocalHour) &&
		config.postTroughMinLocalHour >= 0 &&
		config.postTroughMinLocalHour <= 23 &&
		Number.isFinite(config.postTroughMinHoursSinceLow) &&
		config.postTroughMinHoursSinceLow >= 0 &&
		config.postTroughMinHoursSinceLow <= 12 &&
		Number.isFinite(config.postTroughMinRiseC) &&
		config.postTroughMinRiseC > 0 &&
		Number.isFinite(config.postTroughMinRiseF) &&
		config.postTroughMinRiseF > 0 &&
		Number.isInteger(config.postTroughBelowMargin) &&
		config.postTroughBelowMargin >= 1 &&
		Number.isFinite(config.minEntryPrice) &&
		config.minEntryPrice >= 0.5 &&
		config.minEntryPrice <= 0.95 &&
		Number.isFinite(config.maxEntryPrice) &&
		config.maxEntryPrice > 0.5 &&
		config.maxEntryPrice < HARD_UPPER_TAIL_BAN_PRICE &&
		config.minEntryPrice < config.maxEntryPrice &&
		Number.isFinite(config.maxLockAgeSec) &&
		config.maxLockAgeSec > 0 &&
		Number.isFinite(config.maxQuoteHoldSec) &&
		config.maxQuoteHoldSec > 0 &&
		Number.isFinite(config.sizeShares) &&
		config.sizeShares > 0
	);
}

/**
 * Pure zero-I/O state machine planning isolated `daily_low` morning post-trough
 * `maker_only` lock orders and cancel-first re-cool/expiration directives.
 * USD caps live exclusively in `risk.*`.
 */
export function planMetarDailyLowOrders(args: {
	readonly input: MetarDailyLowInput;
	readonly config: MetarDailyLowConfig;
}): MetarDailyLowPlan {
	const { input, config } = args;
	if (!isDailyLowConfigValid(config)) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "invalid_config",
		});
	}
	if (
		input.contractKind !== "daily_low" ||
		classifyDailyLowEventSlug(input.eventSlug) !== "daily_low"
	) {
		return skipPlan("blocked", "contract_mode_mismatch", "none", {
			contractKind: input.contractKind ?? null,
			slugKind: classifyDailyLowEventSlug(input.eventSlug),
		});
	}
	if (input.yesTokenId === input.noTokenId) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "identical_token_ids",
		});
	}
	if (input.tickSize === null || !isValidTickSize(input.tickSize)) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "invalid_tick_size",
		});
	}
	if (
		input.minOrderShares === null ||
		!Number.isFinite(input.minOrderShares) ||
		input.minOrderShares <= 0
	) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "invalid_min_order_shares",
		});
	}
	if (
		!Number.isFinite(input.nowMs) ||
		!Number.isFinite(input.dayEndUtcMs) ||
		!Number.isInteger(input.stationUtcOffsetMin) ||
		input.stationUtcOffsetMin < -720 ||
		input.stationUtcOffsetMin > 840
	) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "invalid_clock_or_offset",
		});
	}
	if (input.pendingReview === true) {
		return skipPlan("blocked", "pending_dispute_review", "none", {
			detail: "pending_review_true",
		});
	}
	if (
		input.metarObs.length === 0 ||
		input.metarObs.length > MAX_METAR_OBS_COUNT ||
		input.metarObs.some(
			(obs) => !Number.isFinite(obs.obsAtMs) || !Number.isFinite(obs.tempC),
		)
	) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "invalid_metar_obs",
		});
	}
	if (input.metarObs.some((obs) => obs.obsAtMs > input.nowMs)) {
		return skipPlan("blocked", "stale_metar_fact", "none", {
			detail: "future_metar_obs",
		});
	}

	const derived = deriveDailyLowState(input, config);
	const openSorted = sortedOrdersDailyLow(input.openOrders);

	// Cancel-first pre-book handling ensures re-cool and expiry cancels never wait on quiet or one-sided books.
	if (openSorted.length > 0 && derived.lockInvalidated) {
		const cancellations: MetarDailyLowCancellation[] = openSorted.map(
			(order) => ({
				orderId: order.orderId,
				reason: "recool_cancel",
				tokenId: order.tokenId,
			}),
		);
		return {
			status: "ready",
			reason: "recool_cancel",
			signalKind: "none",
			orders: [],
			cancellations,
			diagnostics: { canceledCount: cancellations.length },
		};
	}

	const expiredCancels: MetarDailyLowCancellation[] = openSorted
		.filter(
			(order) =>
				input.nowMs - order.placedAtMs > config.maxQuoteHoldSec * 1_000,
		)
		.map((order) => ({
			orderId: order.orderId,
			reason: "lock_expired_cancel",
			tokenId: order.tokenId,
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

	// METAR freshness gates (safety constants, zero user config knobs).
	if (derived.latestRoutineObsAtMs !== null) {
		const metarAgeSec = (input.nowMs - derived.latestRoutineObsAtMs) / 1_000;
		if (
			!Number.isFinite(metarAgeSec) ||
			metarAgeSec < 0 ||
			metarAgeSec > MAX_METAR_AGE_SEC
		) {
			return skipPlan("blocked", "stale_metar_fact", "none", {
				metarAgeSec: Number.isFinite(metarAgeSec)
					? Number(metarAgeSec.toFixed(1))
					: null,
			});
		}
	}
	if (input.metarReceiptAtMs === null) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "missing_metar_receipt_timestamp",
		});
	}
	const receiptAgeSec = (input.nowMs - input.metarReceiptAtMs) / 1_000;
	if (
		!Number.isFinite(receiptAgeSec) ||
		receiptAgeSec < 0 ||
		receiptAgeSec > MAX_METAR_AGE_SEC
	) {
		return skipPlan("blocked", "stale_metar_fact", "none", {
			metarReceiptAgeSec: Number.isFinite(receiptAgeSec)
				? Number(receiptAgeSec.toFixed(1))
				: null,
		});
	}

	// IDLE -> ARMED_LOCK non-entry gates checked cleanly before target-side book when no orders rest.
	if (openSorted.length === 0) {
		if (derived.latestObsIsSpeci) {
			return skipPlan("skipped", "no_lock_signal", "none", {
				detail: "speci_ignored",
			});
		}
		if (derived.latestRoutineObsAtMs === null) {
			return skipPlan("skipped", "no_lock_signal", "none", {
				detail: "no_routine_metar_obs",
			});
		}
		if (!input.acceptingOrders) {
			return skipPlan("skipped", "no_lock_signal", "none", {
				detail: "not_accepting_orders",
			});
		}
		if (input.nowMs >= input.dayEndUtcMs) {
			return skipPlan("skipped", "no_lock_signal", "none", {
				detail: "market_ended",
			});
		}
		if (
			derived.signalKind === "none" ||
			derived.targetSide === null ||
			derived.lockActivatedAtMs === null
		) {
			return skipPlan("skipped", "no_lock_signal", "none", {
				observedLow: derived.observedLow,
				latestTemp: derived.latestTemp,
				localHour:
					derived.localHour !== null
						? Number(derived.localHour.toFixed(2))
						: null,
			});
		}
		if (input.alreadyEntered) {
			return skipPlan("skipped", "already_placed", derived.signalKind);
		}
		const earlyLockAgeSec = (input.nowMs - derived.lockActivatedAtMs) / 1_000;
		if (
			!Number.isFinite(earlyLockAgeSec) ||
			earlyLockAgeSec < 0 ||
			earlyLockAgeSec > config.maxLockAgeSec
		) {
			return skipPlan("skipped", "lock_window_expired", derived.signalKind, {
				lockAgeSec: Number.isFinite(earlyLockAgeSec)
					? Number(earlyLockAgeSec.toFixed(1))
					: null,
				maxLockAgeSec: config.maxLockAgeSec,
			});
		}
	}

	// Target-side book freshness and validity (ABSENT_IS_OLD fallback to bookObservedAtMs).
	const targetSide = derived.targetSide;
	const targetBookObservedAtMs =
		targetSide === "YES"
			? input.yesBookObservedAtMs !== undefined
				? input.yesBookObservedAtMs
				: input.bookObservedAtMs
			: targetSide === "NO"
				? input.noBookObservedAtMs !== undefined
					? input.noBookObservedAtMs
					: input.bookObservedAtMs
				: input.bookObservedAtMs;
	if (targetBookObservedAtMs === null) {
		return skipPlan("blocked", "invalid_input", derived.signalKind, {
			detail:
				targetSide === "YES"
					? "missing_book_timestamp:yes"
					: targetSide === "NO"
						? "missing_book_timestamp:no"
						: "missing_book_timestamp",
			targetSide,
		});
	}
	const bookAgeSec = (input.nowMs - targetBookObservedAtMs) / 1_000;
	if (
		!Number.isFinite(bookAgeSec) ||
		bookAgeSec < 0 ||
		bookAgeSec > MAX_BOOK_AGE_SEC
	) {
		return skipPlan("blocked", "stale_book_fact", derived.signalKind, {
			bookAgeSec: Number.isFinite(bookAgeSec)
				? Number(bookAgeSec.toFixed(1))
				: null,
			targetSide,
		});
	}

	if (
		derived.signalKind === "none" ||
		targetSide === null ||
		derived.lockActivatedAtMs === null
	) {
		return skipPlan("skipped", "no_lock_signal", "none", {
			observedLow: derived.observedLow,
			latestTemp: derived.latestTemp,
			localHour:
				derived.localHour !== null
					? Number(derived.localHour.toFixed(2))
					: null,
		});
	}

	const targetBook = targetSide === "YES" ? input.yesBook : input.noBook;
	if (!validBookTopDailyLow(targetBook)) {
		return skipPlan("blocked", "invalid_input", derived.signalKind, {
			detail: "invalid_target_book",
			targetSide,
		});
	}

	// Post-book resting-order guards.
	if (derived.latestObsIsSpeci) {
		return skipPlan("skipped", "no_lock_signal", "none", {
			detail: "speci_ignored",
		});
	}
	if (!input.acceptingOrders) {
		return skipPlan("skipped", "no_lock_signal", "none", {
			detail: "not_accepting_orders",
		});
	}
	if (input.nowMs >= input.dayEndUtcMs) {
		return skipPlan("skipped", "no_lock_signal", "none", {
			detail: "market_ended",
		});
	}
	if (input.alreadyEntered || openSorted.length > 0) {
		return skipPlan("skipped", "already_placed", derived.signalKind);
	}

	const lockAgeSec = (input.nowMs - derived.lockActivatedAtMs) / 1_000;
	const refPrice = targetBook.bestBid;
	if (
		refPrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS ||
		refPrice > config.maxEntryPrice + EPS
	) {
		return skipPlan("skipped", "price_banned_upper_tail", derived.signalKind, {
			targetSide,
			refPrice,
			maxEntryPrice: config.maxEntryPrice,
		});
	}
	if (refPrice < config.minEntryPrice - EPS) {
		return skipPlan("skipped", "price_below_crowd_floor", derived.signalKind, {
			targetSide,
			refPrice,
			minEntryPrice: config.minEntryPrice,
		});
	}

	const limitPrice = floorToTick(targetBook.bestBid, input.tickSize);
	if (limitPrice === null || limitPrice <= 0) {
		return skipPlan("skipped", "would_cross_book", derived.signalKind, {
			detail: "non_positive_limit",
		});
	}
	if (limitPrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS) {
		return skipPlan("skipped", "price_banned_upper_tail", derived.signalKind, {
			limitPrice,
		});
	}
	if (limitPrice < config.minEntryPrice - EPS) {
		return skipPlan("skipped", "price_below_crowd_floor", derived.signalKind, {
			targetSide,
			limitPrice,
			minEntryPrice: config.minEntryPrice,
		});
	}
	if (limitPrice >= targetBook.bestAsk - EPS) {
		return skipPlan("skipped", "would_cross_book", derived.signalKind, {
			limitPrice,
			bestAsk: targetBook.bestAsk,
		});
	}
	const requiredDepth = Math.max(
		input.minOrderShares,
		MIN_MAKER_BID_DEPTH_SHARES,
	);
	if (
		targetBook.bidQueueAheadSh !== undefined &&
		targetBook.bidQueueAheadSh < requiredDepth - EPS
	) {
		return skipPlan("skipped", "below_min_order", derived.signalKind, {
			detail: "thin_top_bid_depth",
			targetSide,
			shares: config.sizeShares,
			bidQueueAheadSh: targetBook.bidQueueAheadSh,
			minBidDepthShares: requiredDepth,
		});
	}

	const shares = config.sizeShares;
	if (shares < input.minOrderShares - EPS) {
		return skipPlan("skipped", "below_min_order", derived.signalKind, {
			shares,
			minOrderShares: input.minOrderShares,
		});
	}

	const tokenId = targetSide === "YES" ? input.yesTokenId : input.noTokenId;
	const order: MetarDailyLowDesiredOrder = {
		tokenId,
		outcome: targetSide,
		side: "BUY",
		sizeUsdc: roundUsdcDailyLow(shares * limitPrice),
		shares,
		limitPrice,
		positionBranch: derived.signalKind,
	};

	return {
		status: "ready",
		reason: "lock_quote_placed",
		signalKind: derived.signalKind,
		orders: [order],
		cancellations: [],
		diagnostics: {
			temperatureMode: config.temperatureMode,
			executionMode: config.executionMode,
			signalKind: derived.signalKind,
			observedLow: derived.observedLow,
			latestTemp: derived.latestTemp,
			localHour:
				derived.localHour !== null
					? Number(derived.localHour.toFixed(2))
					: null,
			lockActivatedAtMs: derived.lockActivatedAtMs,
			lockAgeSec: Number(lockAgeSec.toFixed(1)),
			limitPrice,
			shares,
			...(targetBook.bidQueueAheadSh !== undefined
				? { bidQueueAheadSh: targetBook.bidQueueAheadSh }
				: {}),
		},
	};
}
