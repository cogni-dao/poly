// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/maker-markout`
 * Purpose: The one pure tape-markout calculator (`poly.maker-markout@1`, task.1791071207): the move of the
 *   public trade tape after each of our own BUY fills, at one or more horizons, with the event-clustered
 *   standard error the sequential read needs. `quant-health.ts` (the 2-hourly job) calls it for its 60 s read;
 *   the node calculator in `bootstrap/capabilities` calls it for the hourly rows.
 * Scope: Pure. No I/O, no clock, outside `planner/` so `MARKET_MAKER_PLANNER_DIGEST` stays untouched. The
 *   caller reads fills and the tape (outside any database transaction) and passes both in.
 * Invariants:
 *   - ONE_CALCULATOR: the tape-price rule below is the only one. The job and the calculator share it.
 *   - TAPE_PRICE_RULE: for a fill at `t` and horizon `h`, the size-weighted mean of other wallets' prints on
 *     the fill's own token inside `[t + h ± 5 s]`; else the latest print in `(t, t + h]`; else no sample.
 *     Never a print from hours later.
 *   - OWN_BUYS_ONLY: only BUY fills with a finite price and timestamp inside the half-open window
 *     `[sinceMs, untilMs)` count; a fill whose mark falls after `tapeEndMs` (default `untilMs`) is skipped,
 *     never extrapolated.
 *   - CLUSTERED_BY_EVENT: fills of one event are not independent. The standard error and t use the
 *     cluster-robust variance of the fill mean, one cluster per event key (the condition when no event key
 *     is given). Fewer than 2 clusters gives no standard error.
 *   - PARTIAL_IS_FLAGGED: a condition whose tape was truncated before the window start sets `partial`; the
 *     caller decides what that blocks. Never a silent 0.
 *   - MARKOUT_IS_INPUT: a markout describes. It is never proof of profit (quant-proof-checklist step 8).
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/quant-proof-checklist, work/items/task.1791071207,
 *   work/items/story.5055
 * @public
 */

const POLYMARKET_MARKET_PREFIX = "prediction-market:polymarket:";

/** Half-width of the window around `t + h` whose prints are size-weighted. */
export const MARKOUT_TOLERANCE_MS = 5_000;

/** The horizons the hourly rows publish. */
export const MAKER_MARKOUT_HORIZONS_MS = Object.freeze({
	"60s": 60_000,
	"300s": 300_000,
} as const);

export interface MarkoutTradePrint {
	readonly tokenId: string;
	readonly price: number;
	readonly timestampMs: number;
	readonly size?: number;
}

export interface MarkoutFill {
	readonly conditionId: string;
	readonly tokenId: string;
	readonly side: string;
	readonly price?: number;
	readonly timestampMs?: number;
	/** Cluster key. The condition id stands in when the caller has no event key. */
	readonly eventKey?: string | null;
}

export interface MarkoutHorizonSummary {
	readonly horizonMs: number;
	/** Fills with a tape sample. */
	readonly n: number;
	/** Distinct clusters (events) among those fills. */
	readonly events: number;
	/** Mean of (tape price − fill price) per share, in price units (0.01 = 1 c). */
	readonly mean: number | null;
	/** Fill-level sample standard deviation, kept for the job's existing t. */
	readonly std: number | null;
	/** Fill-level t (assumes independent fills). The job's halt rule uses it. */
	readonly tStat: number | null;
	/** Cluster-robust standard error of the mean, by event. */
	readonly seEvent: number | null;
	/** Cluster-robust t of the mean, by event. */
	readonly tEvent: number | null;
	/** BUY fills in the window whose horizon fell after the window end, so were skipped. */
	readonly skippedAfterWindow: number;
	/** BUY fills in the window with no usable print. */
	readonly noSample: number;
}

export interface MarkoutResult {
	readonly byHorizon: Readonly<Record<number, MarkoutHorizonSummary>>;
	readonly partial: boolean;
}

export function normalizeConditionKey(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed.startsWith(POLYMARKET_MARKET_PREFIX)) {
		return trimmed.slice(POLYMARKET_MARKET_PREFIX.length);
	}
	return trimmed;
}

/** The tape price a fill is marked to, or null when the tape has no usable print. */
export function resolveTapeMarkoutPrice(
	sortedTrades: readonly MarkoutTradePrint[],
	tokenId: string,
	fillTimestampMs: number,
	targetTs: number,
): number | null {
	let weightedShares = 0;
	let weightedNotional = 0;
	let lastBeforeTarget: MarkoutTradePrint | null = null;

	for (const trade of sortedTrades) {
		if (trade.tokenId !== tokenId) continue;
		if (trade.timestampMs <= fillTimestampMs) continue;
		if (!Number.isFinite(trade.price)) continue;

		// Parity with market-maker-canary-read.mjs: size-weighted prints in [target ± 5s],
		// else the latest print inside (fillTs, targetTs]; never unbounded hours later.
		if (Math.abs(trade.timestampMs - targetTs) <= MARKOUT_TOLERANCE_MS) {
			const sz =
				typeof trade.size === "number" &&
				Number.isFinite(trade.size) &&
				trade.size > 0
					? trade.size
					: 1;
			weightedShares += sz;
			weightedNotional += sz * trade.price;
		}
		if (trade.timestampMs <= targetTs) {
			lastBeforeTarget = trade;
		} else if (trade.timestampMs > targetTs + MARKOUT_TOLERANCE_MS) {
			break;
		}
	}

	if (weightedShares > 0) return weightedNotional / weightedShares;
	return lastBeforeTarget ? lastBeforeTarget.price : null;
}

interface Accumulator {
	readonly deltas: number[];
	readonly byEvent: Map<string, { sum: number; n: number }>;
	skippedAfterWindow: number;
	noSample: number;
}

function summarize(horizonMs: number, acc: Accumulator): MarkoutHorizonSummary {
	const n = acc.deltas.length;
	const base = {
		horizonMs,
		skippedAfterWindow: acc.skippedAfterWindow,
		noSample: acc.noSample,
	};
	if (n === 0) {
		return {
			...base,
			n: 0,
			events: 0,
			mean: null,
			std: null,
			tStat: null,
			seEvent: null,
			tEvent: null,
		};
	}
	let sum = 0;
	for (const d of acc.deltas) sum += d;
	const mean = sum / n;
	const events = acc.byEvent.size;
	if (n < 2) {
		return {
			...base,
			n,
			events,
			mean,
			std: null,
			tStat: null,
			seEvent: null,
			tEvent: null,
		};
	}
	let sumSq = 0;
	for (const d of acc.deltas) {
		const diff = d - mean;
		sumSq += diff * diff;
	}
	const std = Math.sqrt(sumSq / (n - 1));
	const se = std / Math.sqrt(n);
	const tStat = se > 0 ? mean / se : null;

	// Cluster-robust variance of a mean: sum over clusters of (S_g - mean * n_g)^2,
	// with the G / (G - 1) small-sample factor, divided by n^2.
	let seEvent: number | null = null;
	let tEvent: number | null = null;
	if (events >= 2) {
		let clusterSq = 0;
		for (const c of acc.byEvent.values()) {
			const r = c.sum - mean * c.n;
			clusterSq += r * r;
		}
		const variance = (clusterSq * (events / (events - 1))) / (n * n);
		seEvent = Math.sqrt(variance);
		tEvent = seEvent > 0 ? mean / seEvent : null;
	}
	return { ...base, n, events, mean, std, tStat, seEvent, tEvent };
}

/**
 * The tape markout of our own BUY fills at each horizon, over `[sinceMs, untilMs)`.
 * `tradesByCondition` is keyed by normalized condition id and holds other wallets' prints.
 */
export function computeMakerMarkout(input: {
	readonly fills: readonly MarkoutFill[];
	readonly sinceMs: number;
	readonly untilMs: number;
	/**
	 * Latest instant a mark may land on. Defaults to `untilMs` (the job's rule). The node
	 * calculator passes the read time, so a fill late in the count window still gets its 5 min mark.
	 */
	readonly tapeEndMs?: number;
	readonly horizonsMs: readonly number[];
	readonly contaminated?: ReadonlySet<string>;
	readonly tradesByCondition: ReadonlyMap<string, readonly MarkoutTradePrint[]>;
	readonly truncatedTradeConditions?: ReadonlySet<string>;
}): MarkoutResult {
	const tapeEndMs = input.tapeEndMs ?? input.untilMs;
	const contaminated = input.contaminated ?? new Set<string>();
	const truncated = input.truncatedTradeConditions ?? new Set<string>();
	let partial = false;

	const sortedByCondition = new Map<string, readonly MarkoutTradePrint[]>();
	const sortedTrades = (conditionId: string): readonly MarkoutTradePrint[] => {
		const cached = sortedByCondition.get(conditionId);
		if (cached) return cached;
		const sorted = [...(input.tradesByCondition.get(conditionId) ?? [])].sort(
			(a, b) => a.timestampMs - b.timestampMs,
		);
		sortedByCondition.set(conditionId, sorted);
		return sorted;
	};

	const acc = new Map<number, Accumulator>();
	for (const h of input.horizonsMs) {
		acc.set(h, {
			deltas: [],
			byEvent: new Map(),
			skippedAfterWindow: 0,
			noSample: 0,
		});
	}

	for (const fill of input.fills) {
		if (fill.side.toUpperCase() !== "BUY") continue;
		const ts = fill.timestampMs;
		if (ts === undefined || !Number.isFinite(ts)) continue;
		if (ts < input.sinceMs || ts >= input.untilMs) continue;
		if (typeof fill.price !== "number" || !Number.isFinite(fill.price)) {
			continue;
		}
		const conditionId = normalizeConditionKey(fill.conditionId);
		if (!conditionId || contaminated.has(conditionId)) continue;

		if (truncated.has(conditionId)) partial = true;
		const eventKey = fill.eventKey?.trim() || conditionId;

		for (const h of input.horizonsMs) {
			const a = acc.get(h) as Accumulator;
			const targetTs = ts + h;
			if (targetTs > tapeEndMs) {
				a.skippedAfterWindow += 1;
				continue;
			}
			const later = resolveTapeMarkoutPrice(
				sortedTrades(conditionId),
				fill.tokenId,
				ts,
				targetTs,
			);
			if (later === null) {
				a.noSample += 1;
				continue;
			}
			const delta = later - fill.price;
			a.deltas.push(delta);
			const cluster = a.byEvent.get(eventKey);
			if (cluster) {
				cluster.sum += delta;
				cluster.n += 1;
			} else {
				a.byEvent.set(eventKey, { sum: delta, n: 1 });
			}
		}
	}

	const byHorizon: Record<number, MarkoutHorizonSummary> = {};
	for (const h of input.horizonsMs) {
		byHorizon[h] = summarize(h, acc.get(h) as Accumulator);
	}
	return { byHorizon, partial };
}
