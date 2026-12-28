// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-market-provider/adapters/kalshi/kalshi-orderbook`
 * Purpose: Pure bounded integer-tick Kalshi L2 orderbook reconstruction and
 *   Stoikov micro-price computation (1:1 port of
 *   `sidecars/paper-trader/kalshi_orderbook.py:830-983`).
 * Scope: Zero I/O, zero env vars. Subpath export only.
 * Invariants:
 *   - INTEGER_TICKS: prices stored as integer ticks `1..9_999` (`PRICE_SCALE = 10_000`).
 *   - BOUNDED_DEPTH: retains highest `maxLevels` (default 100) bid ticks per
 *     side (`yesBids`, `noBids`) so best YES bid and best YES ask stay exact.
 *   - FAIL_CLOSED: returns `null` (never falls back to `lastPrice`) when empty,
 *     pre-snapshot, zero-size, non-finite, crossed, locked, or at `0`/`1`.
 *   - SINGLE_INVERSION: `topOfBook(inverted)` applies `1 - x` once to match
 *     Polymarket `outcomes[0]`.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-sports-data-feeds,
 *   work/items/task.1791071406
 * @public
 */

export const KALSHI_ORDERBOOK_PRICE_SCALE = 10_000;
export const KALSHI_ORDERBOOK_MAX_LEVELS_PER_SIDE = 100;
export const KALSHI_ORDERBOOK_MICRO_EPS = 0.0005;

const MIN_TICK = 1;
const MAX_TICK = 9_999;
const SIZE_EPS = 1e-9;

export interface KalshiTopOfBook {
	readonly bestBid: number;
	readonly bestAsk: number;
	readonly bestBidSize: number;
	readonly bestAskSize: number;
	readonly mid: number;
	readonly microPrice: number;
	readonly spreadCents: number;
}

function toFiniteNum(raw: unknown): number | null {
	if (typeof raw === "number") {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function roundTo(val: number, decimals: number): number {
	const factor = 10 ** decimals;
	return Math.round(val * factor) / factor;
}

function parsePriceTick(rawDollars: unknown, cents = false): number | null {
	const val = toFiniteNum(rawDollars);
	if (val === null) return null;
	const dollars = cents ? val / 100 : val;
	if (!(dollars > 0 && dollars < 1)) return null;
	const tick = Math.round(dollars * KALSHI_ORDERBOOK_PRICE_SCALE);
	if (tick >= MIN_TICK && tick <= MAX_TICK) return tick;
	return null;
}

function parseSize(raw: unknown): number | null {
	const val = toFiniteNum(raw);
	if (val === null || val < 0) return null;
	return val;
}

function applyBoundedBidLevel(
	levels: Map<number, number>,
	tick: number,
	qty: number,
	maxLevels: number,
): void {
	if (qty <= SIZE_EPS) {
		levels.delete(tick);
		return;
	}
	if (levels.has(tick)) {
		levels.set(tick, qty);
		return;
	}
	if (levels.size < maxLevels) {
		levels.set(tick, qty);
		return;
	}
	// Retain highest `maxLevels` bid ticks on both `yesBids` and `noBids`
	// so best YES bid (max yesBids) and best YES ask (1 - max noBids) stay exact.
	let floorTick = Number.POSITIVE_INFINITY;
	for (const key of levels.keys()) {
		if (key < floorTick) floorTick = key;
	}
	if (tick <= floorTick) return;
	levels.delete(floorTick);
	levels.set(tick, qty);
}

function extractSnapshotSide(
	msg: Readonly<Record<string, unknown>>,
	side: "yes" | "no",
): readonly (readonly [number, number])[] {
	const keys: readonly (readonly [string, boolean])[] = [
		[`${side}_dollars_fp`, false],
		[`${side}_dollars`, false],
		[side, true],
	];
	for (const [key, isCents] of keys) {
		const raw = msg[key];
		if (!Array.isArray(raw)) continue;
		const parsed: (readonly [number, number])[] = [];
		for (const entry of raw) {
			if (!Array.isArray(entry) || entry.length !== 2) continue;
			const tick = parsePriceTick(entry[0], isCents);
			const qty = parseSize(entry[1]);
			if (tick !== null && qty !== null && qty > SIZE_EPS) {
				parsed.push([tick, qty]);
			}
		}
		return parsed;
	}
	return [];
}

function maxTick(levels: Map<number, number>): number {
	let best = Number.NEGATIVE_INFINITY;
	for (const key of levels.keys()) {
		if (key > best) best = key;
	}
	return best;
}

/**
 * Bounded per-market integer-tick Kalshi orderbook retaining the highest
 * `maxLevels` bid ticks per side (`yesBids`, `noBids`).
 */
export class KalshiOrderbookBook {
	readonly maxLevels: number;
	private yesBids = new Map<number, number>();
	private noBids = new Map<number, number>();
	private snapshotReceived = false;

	constructor(maxLevels = KALSHI_ORDERBOOK_MAX_LEVELS_PER_SIDE) {
		this.maxLevels = Math.max(1, maxLevels);
	}

	get hasSnapshot(): boolean {
		return this.snapshotReceived;
	}

	get yesLevelCount(): number {
		return this.yesBids.size;
	}

	get noLevelCount(): number {
		return this.noBids.size;
	}

	reset(): void {
		this.yesBids.clear();
		this.noBids.clear();
		this.snapshotReceived = false;
	}

	applySnapshot(msg: Readonly<Record<string, unknown>>): void {
		const yesLevels = extractSnapshotSide(msg, "yes");
		const noLevels = extractSnapshotSide(msg, "no");
		const nextYes = new Map<number, number>();
		const nextNo = new Map<number, number>();
		for (const [tick, qty] of yesLevels) {
			applyBoundedBidLevel(nextYes, tick, qty, this.maxLevels);
		}
		for (const [tick, qty] of noLevels) {
			applyBoundedBidLevel(nextNo, tick, qty, this.maxLevels);
		}
		this.yesBids = nextYes;
		this.noBids = nextNo;
		this.snapshotReceived = true;
	}

	/** Apply one incremental delta. Returns `false` if received before snapshot. */
	applyDelta(msg: Readonly<Record<string, unknown>>): boolean {
		if (!this.snapshotReceived) return false;
		const side = msg.side;
		if (side !== "yes" && side !== "no") return true;
		const tick =
			msg.price_dollars !== null && msg.price_dollars !== undefined
				? parsePriceTick(msg.price_dollars, false)
				: parsePriceTick(msg.price, true);
		const deltaRaw =
			msg.delta_fp !== null && msg.delta_fp !== undefined
				? msg.delta_fp
				: msg.delta;
		const delta = toFiniteNum(deltaRaw);
		if (tick === null || delta === null) return true;
		const levels = side === "yes" ? this.yesBids : this.noBids;
		const nextQty = (levels.get(tick) ?? 0) + delta;
		applyBoundedBidLevel(levels, tick, nextQty, this.maxLevels);
		return true;
	}

	/** Compute top-of-book & Stoikov micro-price oriented to Polymarket `outcomes[0]`. */
	topOfBook(inverted = false): KalshiTopOfBook | null {
		if (
			!this.snapshotReceived ||
			this.yesBids.size === 0 ||
			this.noBids.size === 0
		) {
			return null;
		}
		const bestYesTick = maxTick(this.yesBids);
		const bestNoTick = maxTick(this.noBids);
		const yesBidSize = this.yesBids.get(bestYesTick);
		const yesAskSize = this.noBids.get(bestNoTick);
		if (
			yesBidSize === undefined ||
			yesAskSize === undefined ||
			!Number.isFinite(yesBidSize) ||
			!Number.isFinite(yesAskSize) ||
			yesBidSize <= 0 ||
			yesAskSize <= 0 ||
			yesBidSize + yesAskSize <= 0
		) {
			return null;
		}
		const yesBid = bestYesTick / KALSHI_ORDERBOOK_PRICE_SCALE;
		const yesAsk =
			(KALSHI_ORDERBOOK_PRICE_SCALE - bestNoTick) /
			KALSHI_ORDERBOOK_PRICE_SCALE;
		if (!(yesBid > 0 && yesBid < yesAsk && yesAsk < 1)) {
			return null;
		}
		const yesMid = (yesBid + yesAsk) / 2;
		const yesMicro =
			(yesBid * yesAskSize + yesAsk * yesBidSize) / (yesBidSize + yesAskSize);

		const bestBid = inverted ? roundTo(1 - yesAsk, 4) : roundTo(yesBid, 4);
		const bestAsk = inverted ? roundTo(1 - yesBid, 4) : roundTo(yesAsk, 4);
		const bestBidSize = inverted
			? roundTo(yesAskSize, 2)
			: roundTo(yesBidSize, 2);
		const bestAskSize = inverted
			? roundTo(yesBidSize, 2)
			: roundTo(yesAskSize, 2);
		const mid = inverted ? roundTo(1 - yesMid, 6) : roundTo(yesMid, 6);
		const microPrice = inverted
			? roundTo(1 - yesMicro, 6)
			: roundTo(yesMicro, 6);

		if (!Number.isFinite(microPrice) || microPrice <= 0 || microPrice >= 1) {
			return null;
		}
		const spreadCents = roundTo((bestAsk - bestBid) * 100, 4);
		return {
			bestBid,
			bestAsk,
			bestBidSize,
			bestAskSize,
			mid,
			microPrice,
			spreadCents,
		};
	}
}
