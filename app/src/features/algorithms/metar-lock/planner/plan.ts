// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/planner/plan`
 * Purpose: Pure, zero-I/O planner for `poly.metar-lock` — derives daily high
 *   and post-observation lock state directly from bounded raw `metarObs[]`
 *   entries, `stationUtcOffsetMin`, and `nowMs` (`RUNTIME_DECIDES_NOTHING`).
 *   Enforces hard upper-tail bans (`>= 0.96`), crowd-agreement floor (`< 0.87`),
 *   fresh-lock entry windows, cancel-on-rewarm, max hold expiration, and exact
 *   integer tick parity at `scale=100` (`0.01`) and `scale=1000` (`0.001`).
 * Scope: Pure. Relative imports only. Zero external imports, zero clocks, zero
 *   USD loss/capital caps (`ONE_CAP_LAYER`: caps belong in `risk.*`).
 * Invariants:
 *   - SAME_INPUT_SAME_OUTPUT — deterministic derivation and sorted output.
 *   - UNKNOWN_REFUSES — missing, malformed, or stale facts fail closed.
 *   - HARD_UPPER_TAIL_BAN — prices `>= 0.96` are always refused.
 *   - MAKER_POST_ONLY — `maker_only` never emits crossing bids.
 *   - ROUTINE_METAR_ONLY — `SPECI` records never trigger entries.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   https://poly.cognidao.org/knowledge/contrib-poly-flock-leader-conductor-510a2a70,
 *   work/items/story.5073
 * @public
 */

export const METAR_LOCK_ALGORITHM_ID = "poly.metar-lock" as const;
export const METAR_LOCK_CODE_VERSION = "metar-lock/routine-post-peak" as const;
export const METAR_LOCK_CONFIG_CONTRACT = "metar-lock-config-contract" as const;

export const HARD_UPPER_TAIL_BAN_PRICE = 0.96;
export const MAX_METAR_AGE_SEC = 4200;
export const MAX_BOOK_AGE_SEC = 30;
export const MAX_METAR_OBS_COUNT = 256;
export const MIN_MAKER_BID_DEPTH_SHARES = 25;

const EPS = 1e-9;
const GLITCH_JUMP_TENTHS_C = 50;
const DAY_MS = 86_400_000;

export const METAR_LOCK_REASONS = [
	"lock_quote_placed",
	"rewarm_cancel",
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
] as const;

export type MetarLockReason = (typeof METAR_LOCK_REASONS)[number];

export type MetarLockSignalKind =
	| "eliminated_no"
	| "post_peak_above_no"
	| "post_peak_winner_yes"
	| "none";

export type MetarLockExecutionMode = "maker_only" | "diagnostic_cross";
export type MetarLockTempUnit = "C" | "F";

export interface MetarLockConfig {
	readonly executionMode: MetarLockExecutionMode;
	readonly enableEliminatedNo: boolean;
	readonly enablePostPeakAboveNo: boolean;
	readonly enablePostPeakWinnerYes: boolean;
	readonly postPeakMinLocalHour: number;
	readonly postPeakMinHoursSinceHigh: number;
	readonly postPeakMinDropC: number;
	readonly postPeakMinDropF: number;
	readonly postPeakAboveMargin: number;
	readonly minEntryPrice: number;
	readonly maxEntryPrice: number;
	readonly maxLockAgeSec: number;
	readonly maxQuoteHoldSec: number;
	readonly sizeShares: number;
	readonly crossSlippageCents: number;
}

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
	sizeShares: 20,
	crossSlippageCents: 2,
});

export interface MetarLockObs {
	readonly obsAtMs: number;
	readonly tempC: number;
	readonly isSpeci: boolean;
}

export interface MetarLockBookTop {
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly bidQueueAheadSh?: number | undefined;
}

export interface MetarLockOpenOrder {
	readonly orderId: string;
	readonly tokenId: string;
	readonly side: "BUY" | "SELL";
	readonly price: number;
	readonly shares: number;
	readonly placedAtMs: number;
}

export interface MetarLockInput {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly unit: MetarLockTempUnit;
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly acceptingOrders: boolean;
	readonly pendingReview: boolean | null;
	readonly dayEndUtcMs: number;
	readonly stationIcao: string;
	readonly stationUtcOffsetMin: number;
	readonly alreadyEntered: boolean;
	readonly metarObs: readonly MetarLockObs[];
	readonly nowMs: number;
	readonly bookObservedAtMs: number | null;
	readonly yesBookObservedAtMs?: number | null | undefined;
	readonly noBookObservedAtMs?: number | null | undefined;
	readonly metarReceiptAtMs: number | null;
	readonly yesBook: MetarLockBookTop | null;
	readonly noBook: MetarLockBookTop | null;
	readonly openOrders: readonly MetarLockOpenOrder[];
}

export interface MetarLockDesiredOrder {
	readonly tokenId: string;
	readonly outcome: "YES" | "NO";
	readonly side: "BUY";
	readonly sizeUsdc: number;
	readonly shares: number;
	readonly limitPrice: number;
	readonly positionBranch: Exclude<MetarLockSignalKind, "none">;
}

export interface MetarLockCancellation {
	readonly orderId: string;
	readonly reason: "rewarm_cancel" | "lock_expired_cancel";
	readonly tokenId: string;
}

export interface MetarLockPlan {
	readonly status: "ready" | "skipped" | "blocked";
	readonly reason: MetarLockReason;
	readonly signalKind: MetarLockSignalKind;
	readonly orders: readonly MetarLockDesiredOrder[];
	readonly cancellations: readonly MetarLockCancellation[];
	readonly diagnostics: Readonly<Record<string, unknown>>;
}

export interface MetarLockDerivedState {
	readonly latestObsAtMs: number | null;
	readonly latestObsIsSpeci: boolean;
	readonly latestRoutineObsAtMs: number | null;
	readonly routineObsCount: number;
	readonly observedHigh: number | null;
	readonly observedHighAtMs: number | null;
	readonly latestTemp: number | null;
	readonly localHour: number | null;
	readonly signalKind: MetarLockSignalKind;
	readonly targetSide: "YES" | "NO" | null;
	readonly lockActivatedAtMs: number | null;
	readonly lockInvalidated: boolean;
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

/**
 * Exact integer tick floor for both `scale=100` (`tickSize=0.01`) and
 * `scale=1000` (`tickSize=0.001`), avoiding floating-point boundary drift.
 */
export function floorToTick(price: number, tickSize: number): number | null {
	const scale = tickScale(tickSize);
	if (scale === null || !Number.isFinite(price)) return null;
	const ticks = Math.floor(price * scale + EPS);
	return normalizeZero(ticks / scale);
}

/** Pure station local hour in `[0, 24)` from UTC epoch ms and fixed UTC offset minutes. */
export function computeLocalHour(
	utcMs: number,
	stationUtcOffsetMin: number,
): number {
	const shifted = utcMs + stationUtcOffsetMin * 60_000;
	const msInDay = ((shifted % DAY_MS) + DAY_MS) % DAY_MS;
	return normalizeZero(msInDay / 3_600_000);
}

/** Exact integer half-up-toward-+Infinity rounding matching `metar-weather-parser.ts`. */
function roundTenthsToWhole(tenthsC: number, unit: MetarLockTempUnit): number {
	const intTenths = Math.trunc(tenthsC);
	if (unit === "C") {
		return normalizeZero(Math.floor((intTenths + 5) / 10));
	}
	return normalizeZero(Math.floor((intTenths * 9 + 1600 + 25) / 50));
}

function roundUsdc(amount: number): number {
	return normalizeZero(Math.round(amount * 100) / 100);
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
		book.bestAsk < 1 &&
		book.bestAsk > book.bestBid + EPS &&
		(book.bidQueueAheadSh === undefined ||
			(Number.isFinite(book.bidQueueAheadSh) && book.bidQueueAheadSh >= 0))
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

function targetSideOf(signal: MetarLockSignalKind): "YES" | "NO" | null {
	if (signal === "eliminated_no" || signal === "post_peak_above_no") {
		return "NO";
	}
	if (signal === "post_peak_winner_yes") return "YES";
	return null;
}

function classifyCheckpointSignal(
	cp: {
		readonly obsAtMs: number;
		readonly localHour: number;
		readonly observedHigh: number;
		readonly observedHighAtMs: number;
		readonly latestTemp: number;
		readonly routineObsCount: number;
	},
	input: MetarLockInput,
	config: MetarLockConfig,
): MetarLockSignalKind {
	const minDrop =
		input.unit === "C" ? config.postPeakMinDropC : config.postPeakMinDropF;
	const hoursSinceHigh = Math.max(
		0,
		(cp.obsAtMs - cp.observedHighAtMs) / 3_600_000,
	);
	const tempDrop = cp.observedHigh - cp.latestTemp;
	const postPeakCooling =
		cp.localHour >= config.postPeakMinLocalHour &&
		hoursSinceHigh >= config.postPeakMinHoursSinceHigh &&
		tempDrop >= minDrop;

	if (
		config.enableEliminatedNo &&
		input.bracketMaxInclusive !== null &&
		cp.routineObsCount >= 1 &&
		cp.observedHigh > input.bracketMaxInclusive
	) {
		return "eliminated_no";
	}
	if (
		config.enablePostPeakAboveNo &&
		postPeakCooling &&
		input.bracketMinInclusive !== null &&
		input.bracketMinInclusive >= cp.observedHigh + config.postPeakAboveMargin
	) {
		return "post_peak_above_no";
	}
	if (
		config.enablePostPeakWinnerYes &&
		postPeakCooling &&
		bracketContains(
			input.bracketMinInclusive,
			input.bracketMaxInclusive,
			cp.observedHigh,
		)
	) {
		return "post_peak_winner_yes";
	}
	return "none";
}

/**
 * Pure causal derivation of METAR daily high, lock activation timestamp, and
 * rewarm invalidation directly from raw bounded `metarObs[]`.
 * Mirrors the `>5.0°C` single-report glitch filter from `weather-metar-research.ts`.
 */
export function deriveMetarLockState(
	input: MetarLockInput,
	config: MetarLockConfig,
): MetarLockDerivedState {
	const canonicalObs = input.metarObs
		.slice()
		// Same-obsAtMs SPECI + routine tie-break: sort SPECI last so latestAny stays SPECI (fail-safe speci_ignored).
		.sort(
			(a, b) =>
				a.obsAtMs - b.obsAtMs ||
				Number(a.isSpeci) - Number(b.isSpeci) ||
				a.tempC - b.tempC,
		);
	const latestAny = canonicalObs[canonicalObs.length - 1] ?? null;
	if (latestAny === null) {
		return {
			latestObsAtMs: null,
			latestObsIsSpeci: false,
			latestRoutineObsAtMs: null,
			routineObsCount: 0,
			observedHigh: null,
			observedHighAtMs: null,
			latestTemp: null,
			localHour: null,
			signalKind: "none",
			targetSide: null,
			lockActivatedAtMs: null,
			lockInvalidated: input.openOrders.length > 0,
		};
	}

	// Deduplicate routine observations sharing the exact timestamp by keeping the lower temp.
	const byObsAtMs = new Map<number, number>();
	for (const obs of canonicalObs) {
		if (obs.isSpeci) continue;
		const tenthsC = normalizeZero(Math.round(obs.tempC * 10));
		const prev = byObsAtMs.get(obs.obsAtMs);
		if (prev === undefined || tenthsC < prev) {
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
			observedHigh: null,
			observedHighAtMs: null,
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
		readonly observedHigh: number;
		readonly observedHighAtMs: number;
		readonly latestTemp: number;
		readonly routineObsCount: number;
		readonly signalKind: MetarLockSignalKind;
	}> = [];

	let hasAccepted = false;
	let acceptedHighTenthsC = 0;
	let acceptedHighObsAtMs = 0;
	let pendingJump: {
		readonly obsAtMs: number;
		readonly tenthsC: number;
	} | null = null;
	let count = 0;

	for (const cur of routine) {
		if (pendingJump !== null) {
			if (cur.tenthsC >= pendingJump.tenthsC - GLITCH_JUMP_TENTHS_C) {
				if (!hasAccepted || pendingJump.tenthsC > acceptedHighTenthsC) {
					acceptedHighTenthsC = pendingJump.tenthsC;
					acceptedHighObsAtMs = pendingJump.obsAtMs;
				}
				hasAccepted = true;
			}
			pendingJump = null;
		}

		let acceptCur = false;
		if (!hasAccepted) {
			acceptCur = true;
		} else if (cur.tenthsC <= acceptedHighTenthsC + GLITCH_JUMP_TENTHS_C) {
			acceptCur = true;
		} else {
			pendingJump = cur;
		}

		if (acceptCur) {
			if (!hasAccepted || cur.tenthsC > acceptedHighTenthsC) {
				acceptedHighTenthsC = cur.tenthsC;
				acceptedHighObsAtMs = cur.obsAtMs;
			}
			hasAccepted = true;
			count += 1;
		}

		if (!hasAccepted) continue;
		const localHour = computeLocalHour(cur.obsAtMs, input.stationUtcOffsetMin);
		const observedHigh = roundTenthsToWhole(acceptedHighTenthsC, input.unit);
		const latestTemp = roundTenthsToWhole(cur.tenthsC, input.unit);
		const base = {
			obsAtMs: cur.obsAtMs,
			localHour,
			observedHigh,
			observedHighAtMs: acceptedHighObsAtMs,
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
			observedHigh: null,
			observedHighAtMs: null,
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
		observedHigh: latest.observedHigh,
		observedHighAtMs: latest.observedHighAtMs,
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
	reason: MetarLockReason,
	signalKind: MetarLockSignalKind,
	diagnostics: Readonly<Record<string, unknown>> = {},
	cancellations: readonly MetarLockCancellation[] = [],
): MetarLockPlan {
	return {
		status,
		reason,
		signalKind,
		orders: [],
		cancellations,
		diagnostics,
	};
}

function isConfigValid(config: MetarLockConfig): boolean {
	if (
		config.executionMode !== "maker_only" &&
		config.executionMode !== "diagnostic_cross"
	) {
		return false;
	}
	return (
		Number.isFinite(config.postPeakMinLocalHour) &&
		config.postPeakMinLocalHour >= 0 &&
		config.postPeakMinLocalHour <= 23 &&
		Number.isFinite(config.postPeakMinHoursSinceHigh) &&
		config.postPeakMinHoursSinceHigh >= 0 &&
		config.postPeakMinHoursSinceHigh <= 12 &&
		Number.isFinite(config.postPeakMinDropC) &&
		config.postPeakMinDropC > 0 &&
		Number.isFinite(config.postPeakMinDropF) &&
		config.postPeakMinDropF > 0 &&
		Number.isInteger(config.postPeakAboveMargin) &&
		config.postPeakAboveMargin >= 1 &&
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
		config.sizeShares > 0 &&
		Number.isFinite(config.crossSlippageCents) &&
		config.crossSlippageCents >= 0 &&
		config.crossSlippageCents <= 10
	);
}

/**
 * Pure zero-I/O state machine planning METAR post-observation lock orders and
 * cancel-first rewarm/expiration directives. USD caps live in `risk.*`.
 */
export function planMetarLockOrders(args: {
	readonly input: MetarLockInput;
	readonly config: MetarLockConfig;
}): MetarLockPlan {
	const { input, config } = args;
	if (!isConfigValid(config)) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "invalid_config",
		});
	}
	if (input.yesTokenId === input.noTokenId) {
		return skipPlan("blocked", "invalid_input", "none", {
			detail: "identical_token_ids",
		});
	}
	if (input.tickSize === null || tickScale(input.tickSize) === null) {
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

	const derived = deriveMetarLockState(input, config);
	const openSorted = sortedOrders(input.openOrders);

	// Cancel-first pre-book handling ensures rewarm and expiry cancels never wait on quiet books.
	if (openSorted.length > 0 && derived.lockInvalidated) {
		const cancellations: MetarLockCancellation[] = openSorted.map((order) => ({
			orderId: order.orderId,
			reason: "rewarm_cancel",
			tokenId: order.tokenId,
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

	// Freshness gates (safety constants, zero user config knobs).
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
	// IDLE -> ARMED_LOCK gates run before book freshness only when no resting
	// orders are open, so idle/ended/SPECI markets never block on one-sided books
	// while resting orders still hit target-side freshness/validity for fail-safe cancel.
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
	}
	if (
		derived.signalKind === "none" ||
		derived.targetSide === null ||
		derived.lockActivatedAtMs === null
	) {
		return skipPlan("skipped", "no_lock_signal", "none", {
			observedHigh: derived.observedHigh,
			latestTemp: derived.latestTemp,
			localHour:
				derived.localHour !== null
					? Number(derived.localHour.toFixed(2))
					: null,
		});
	}

	const lockAgeSec = (input.nowMs - derived.lockActivatedAtMs) / 1_000;
	// With no resting orders, already-entered holdings and expired lock windows
	// skip cleanly even when the market has gone one-sided. When resting orders
	// exist, target-side freshness and validity still run first for fail-safe cancel.
	if (openSorted.length === 0) {
		if (input.alreadyEntered) {
			return skipPlan("skipped", "already_placed", derived.signalKind);
		}
		if (
			!Number.isFinite(lockAgeSec) ||
			lockAgeSec < 0 ||
			lockAgeSec > config.maxLockAgeSec
		) {
			return skipPlan("skipped", "lock_window_expired", derived.signalKind, {
				lockAgeSec: Number.isFinite(lockAgeSec)
					? Number(lockAgeSec.toFixed(1))
					: null,
				maxLockAgeSec: config.maxLockAgeSec,
			});
		}
	}

	// Target-side book freshness and validity (ABSENT_IS_OLD fallback to bookObservedAtMs).
	const targetBookObservedAtMs =
		derived.targetSide === "YES"
			? input.yesBookObservedAtMs !== undefined
				? input.yesBookObservedAtMs
				: input.bookObservedAtMs
			: input.noBookObservedAtMs !== undefined
				? input.noBookObservedAtMs
				: input.bookObservedAtMs;
	if (targetBookObservedAtMs === null) {
		return skipPlan("blocked", "invalid_input", derived.signalKind, {
			detail:
				derived.targetSide === "YES"
					? "missing_book_timestamp:yes"
					: "missing_book_timestamp:no",
			targetSide: derived.targetSide,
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
			targetSide: derived.targetSide,
		});
	}

	const targetBook =
		derived.targetSide === "YES" ? input.yesBook : input.noBook;
	if (!validBookTop(targetBook)) {
		return skipPlan("blocked", "invalid_input", derived.signalKind, {
			detail: "invalid_target_book",
			targetSide: derived.targetSide,
		});
	}

	// Post-book non-entry gates for resting orders with a fresh, valid target book.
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

	// ARMED_LOCK resting-order guard (after target-side freshness & validity).
	if (input.alreadyEntered || openSorted.length > 0) {
		return skipPlan("skipped", "already_placed", derived.signalKind);
	}

	const refPrice =
		config.executionMode === "maker_only"
			? targetBook.bestBid
			: targetBook.bestAsk;
	if (
		refPrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS ||
		refPrice > config.maxEntryPrice + EPS
	) {
		return skipPlan("skipped", "price_banned_upper_tail", derived.signalKind, {
			targetSide: derived.targetSide,
			refPrice,
			maxEntryPrice: config.maxEntryPrice,
		});
	}
	if (refPrice < config.minEntryPrice - EPS) {
		return skipPlan("skipped", "price_below_crowd_floor", derived.signalKind, {
			targetSide: derived.targetSide,
			refPrice,
			minEntryPrice: config.minEntryPrice,
		});
	}

	const tick = input.tickSize;
	let limitPrice: number | null = null;
	if (config.executionMode === "maker_only") {
		limitPrice = floorToTick(targetBook.bestBid, tick);
		if (limitPrice === null || limitPrice <= 0) {
			return skipPlan("skipped", "would_cross_book", derived.signalKind, {
				detail: "non_positive_limit",
			});
		}
		if (limitPrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS) {
			return skipPlan(
				"skipped",
				"price_banned_upper_tail",
				derived.signalKind,
				{ limitPrice },
			);
		}
		if (limitPrice < config.minEntryPrice - EPS) {
			return skipPlan(
				"skipped",
				"price_below_crowd_floor",
				derived.signalKind,
				{
					targetSide: derived.targetSide,
					limitPrice,
					minEntryPrice: config.minEntryPrice,
				},
			);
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
				targetSide: derived.targetSide,
				shares: config.sizeShares,
				bidQueueAheadSh: targetBook.bidQueueAheadSh,
				minBidDepthShares: requiredDepth,
			});
		}
	} else {
		const rawCross = Math.min(
			config.maxEntryPrice,
			targetBook.bestAsk + config.crossSlippageCents / 100,
		);
		limitPrice = floorToTick(rawCross, tick);
		if (limitPrice === null || limitPrice <= 0) {
			return skipPlan("blocked", "invalid_input", derived.signalKind, {
				detail: "invalid_cross_limit",
			});
		}
		if (limitPrice >= HARD_UPPER_TAIL_BAN_PRICE - EPS) {
			return skipPlan(
				"skipped",
				"price_banned_upper_tail",
				derived.signalKind,
				{ limitPrice },
			);
		}
		if (limitPrice < config.minEntryPrice - EPS) {
			return skipPlan(
				"skipped",
				"price_below_crowd_floor",
				derived.signalKind,
				{
					targetSide: derived.targetSide,
					limitPrice,
					minEntryPrice: config.minEntryPrice,
				},
			);
		}
	}

	const shares = config.sizeShares;
	if (shares < input.minOrderShares - EPS) {
		return skipPlan("skipped", "below_min_order", derived.signalKind, {
			shares,
			minOrderShares: input.minOrderShares,
		});
	}

	const tokenId =
		derived.targetSide === "YES" ? input.yesTokenId : input.noTokenId;
	const order: MetarLockDesiredOrder = {
		tokenId,
		outcome: derived.targetSide,
		side: "BUY",
		sizeUsdc: roundUsdc(shares * limitPrice),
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
			executionMode: config.executionMode,
			signalKind: derived.signalKind,
			observedHigh: derived.observedHigh,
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
