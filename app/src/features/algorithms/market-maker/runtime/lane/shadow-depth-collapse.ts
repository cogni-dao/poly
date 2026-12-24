// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/lane/shadow-depth-collapse`
 * Purpose: Pure bounded-memory causal detector for shadow-only `ws_dual_depth_collapse`
 *   (`dc2_both`: >=70% bid-depth drop within 2c of best bid on both binary legs over 2s).
 * Scope: Pure state machine. Zero I/O, zero clocks, zero logging, outside `planner/`
 *   so `MARKET_MAKER_PLANNER_DIGEST` stays untouched.
 * Invariants:
 *   - BINARY_ONLY — non-binary token sets (`tokenIds.length !== 2` or duplicate ids) are pure no-ops.
 *   - STRICT_PRIOR_REF — the updating leg's reference peak is read strictly before pushing its new sample.
 *   - BOUNDED_PEAK_DEQUE — monotonic decreasing max-deque capped at 256 entries retains `dq[0]` across bursts.
 *   - RESET_ON_INVALID — unavailable/invalid updates and wall-clock step-backs clear that leg's state.
 *   - SHADOW_ONLY — returns telemetry payloads only; never mutates books, plans, or quotes.
 * Links: task.1791071296, story.5062, RN1-A7, RN1-O2
 * @internal
 */

import type { MarketMakerBookUpdate } from "./facts-feed";

export const BAND_CENTS = 2;
export const WINDOW_MS = 2_000;
export const DROP_THRESHOLD = 0.7;
export const COOLDOWN_MS = 2_000;
export const MAX_DEQUE_ENTRIES = 256;

export interface ShadowDepthCollapseEvent {
	readonly token_a: string;
	readonly token_b: string;
	/** Percentage drop on token_a in [0, 100], rounded to 2 decimal places. */
	readonly drop_a_pct: number;
	/** Percentage drop on token_b in [0, 100], rounded to 2 decimal places. */
	readonly drop_b_pct: number;
	readonly ref_a: number;
	readonly cur_a: number;
	readonly ref_b: number;
	readonly cur_b: number;
	readonly bb_a: number;
	readonly bb_b: number;
	readonly ba_a: number;
	readonly ba_b: number;
	readonly band_cents: number;
	readonly window_ms: number;
	readonly cooldown_ms: number;
	readonly drop_threshold_pct: number;
	readonly observed_at_ms: number;
}

export interface ShadowDepthCollapseDetector {
	observe(update: MarketMakerBookUpdate): ShadowDepthCollapseEvent | null;
}

interface DequeEntry {
	readonly ts: number;
	readonly depth: number;
}

interface TokenDepthState {
	cur: {
		depth: number;
		bestBid: number;
		bestAsk: number;
		observedAtMs: number;
	} | null;
	readonly deque: DequeEntry[];
	lastObservedAtMs: number | null;
}

function pruneDeque(deque: DequeEntry[], cutoffMs: number): void {
	while (deque.length > 0 && (deque[0] as DequeEntry).ts < cutoffMs) {
		deque.shift();
	}
}

function roundPct(dropRatio: number): number {
	return Math.round(dropRatio * 10_000) / 100;
}

/**
 * Create a causal dual-leg 2c bid-depth collapse detector for one market.
 * Only binary markets (`tokenIds.length === 2` with distinct ids) are tracked.
 */
export function createShadowDepthCollapseDetector(
	tokenIds: readonly string[],
): ShadowDepthCollapseDetector {
	if (tokenIds.length !== 2) {
		return { observe: () => null };
	}
	const tokenA = tokenIds[0] as string;
	const tokenB = tokenIds[1] as string;
	if (tokenA === "" || tokenB === "" || tokenA === tokenB) {
		return { observe: () => null };
	}

	const stateA: TokenDepthState = {
		cur: null,
		deque: [],
		lastObservedAtMs: null,
	};
	const stateB: TokenDepthState = {
		cur: null,
		deque: [],
		lastObservedAtMs: null,
	};
	let cooldownUntilMs = Number.NEGATIVE_INFINITY;
	let lastFireAtMs: number | null = null;

	return {
		observe(update) {
			const isA = update.tokenId === tokenA;
			if (!isA && update.tokenId !== tokenB) return null;

			const nowMs = update.observedAtMs;
			if (!Number.isFinite(nowMs)) return null;

			const state = isA ? stateA : stateB;
			const otherState = isA ? stateB : stateA;

			// Reset this leg if wall clock stepped backward before recording the new sample.
			if (state.lastObservedAtMs !== null && nowMs < state.lastObservedAtMs) {
				state.cur = null;
				state.deque.length = 0;
				// Clear cooldown only once both legs are before lastFireAtMs so a single out-of-order frame cannot bypass cooldown.
				if (
					lastFireAtMs !== null &&
					nowMs < lastFireAtMs &&
					(otherState.lastObservedAtMs === null ||
						otherState.lastObservedAtMs < lastFireAtMs)
				) {
					cooldownUntilMs = Number.NEGATIVE_INFINITY;
					lastFireAtMs = null;
				}
			}
			state.lastObservedAtMs = nowMs;

			const depth = update.bidDepthWithin2c;
			const book = update.book;
			if (
				book === null ||
				book.bestBid === null ||
				book.bestAsk === null ||
				!Number.isFinite(book.bestBid) ||
				!Number.isFinite(book.bestAsk) ||
				depth === undefined ||
				depth === null ||
				!Number.isFinite(depth) ||
				depth < 0
			) {
				state.cur = null;
				state.deque.length = 0;
				return null;
			}

			const cutoffMs = nowMs - WINDOW_MS;
			const dq = state.deque;
			pruneDeque(dq, cutoffMs);

			// Read reference peak strictly prior to pushing the current sample.
			const updatingRef = dq.length > 0 ? (dq[0] as DequeEntry).depth : null;

			while (
				dq.length > 0 &&
				(dq[dq.length - 1] as DequeEntry).depth <= depth
			) {
				dq.pop();
			}
			if (dq.length < MAX_DEQUE_ENTRIES) {
				dq.push({ ts: nowMs, depth });
			}
			// When full at MAX_DEQUE_ENTRIES, drop the incoming tail entry so dq[0] (pre-collapse peak) survives bursts.

			state.cur = {
				depth,
				bestBid: book.bestBid,
				bestAsk: book.bestAsk,
				observedAtMs: nowMs,
			};

			pruneDeque(otherState.deque, cutoffMs);
			if (stateA.cur === null || stateB.cur === null) return null;
			const ageA = nowMs - stateA.cur.observedAtMs;
			const ageB = nowMs - stateB.cur.observedAtMs;
			if (ageA < 0 || ageA > WINDOW_MS || ageB < 0 || ageB > WINDOW_MS) {
				return null;
			}

			const otherRef =
				otherState.deque.length > 0
					? (otherState.deque[0] as DequeEntry).depth
					: null;
			const refA = isA ? updatingRef : otherRef;
			const refB = isA ? otherRef : updatingRef;
			if (refA === null || refA <= 0 || refB === null || refB <= 0) {
				return null;
			}

			const dropA = (refA - stateA.cur.depth) / refA;
			const dropB = (refB - stateB.cur.depth) / refB;
			if (
				dropA >= DROP_THRESHOLD &&
				dropB >= DROP_THRESHOLD &&
				nowMs >= cooldownUntilMs
			) {
				cooldownUntilMs = nowMs + COOLDOWN_MS;
				lastFireAtMs = nowMs;
				return {
					token_a: tokenA,
					token_b: tokenB,
					drop_a_pct: roundPct(dropA),
					drop_b_pct: roundPct(dropB),
					ref_a: refA,
					cur_a: stateA.cur.depth,
					ref_b: refB,
					cur_b: stateB.cur.depth,
					bb_a: stateA.cur.bestBid,
					bb_b: stateB.cur.bestBid,
					ba_a: stateA.cur.bestAsk,
					ba_b: stateB.cur.bestAsk,
					band_cents: BAND_CENTS,
					window_ms: WINDOW_MS,
					cooldown_ms: COOLDOWN_MS,
					drop_threshold_pct: DROP_THRESHOLD * 100,
					observed_at_ms: nowMs,
				};
			}

			return null;
		},
	};
}
