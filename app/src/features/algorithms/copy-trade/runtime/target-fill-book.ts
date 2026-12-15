// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/target-fill-book`
 * Purpose: Pure reducer holding one target wallet's per-token position as the latest Data API snapshot row plus the chain fills that arrived after it, so the mirror reads the target's condition position without a Data API call per fill (bug.5074).
 * Scope: State + arithmetic only. No I/O, no clock (every time is an explicit argument), no logging. Owned one-per-chain-source by the bootstrap `startPollForTarget` closure; never a registry or a global. Does not call the Data API, RPC, or the planner.
 * Invariants:
 *   - VIEW_IS_AS_OF_FILL — the view folds retained fills up to and including the deciding fill's `(block_number, log_index)`. It is as-of that fill, NOT a historical snapshot: a snapshot row whose watermark is after the deciding fill already contains later fills, and the book cannot take them out. `rows_after_fill` counts those tokens so the decision log shows how often it happens.
 *   - UNKNOWN_IS_UNAVAILABLE — no snapshot, a snapshot older than 180s, a wall-clock fill, a retention-capped token, or a held size with no price (`no_price`) yields `unavailable`; the caller falls back to the Data API. No field is faked to 0.
 *   - COST_BASIS_IS_EX_FEE — snapshot cost is Data API `entry_cost_usdc` (`initialValue`), never `total_cost_usdc`; a folded BUY adds `size_usdc` (ex-fee notional); a folded SELL removes cost at average cost.
 *   - WATERMARK_MONOTONIC_PER_TOKEN — a snapshot row whose watermark is older than the row already held is never adopted.
 *   - FIDELITY_IS_MEASURED — before a row is replaced, `adoptSnapshot` folds the old state with the retained fills through the new row's `last_event_at` second. A token counts as a `comparison` only when it changed (fills were folded, no prior row, or its watermark advanced), so quiet tokens cannot dilute `mismatches` (size or cost off by more than 2%); every skipped token is counted by reason (`skipped_unchanged`, `skipped_cold`, `skipped_wallclock`, `skipped_truncated`; null watermarks are `null_watermarks`). `dominant_flips` counts conditions whose highest-cost token differs between the folded state and the new snapshot (the planner picks dominant by max cost; no config needed), over `dominant_checks` conditions where every snapshot token was comparable and at least one changed.
 *   - NO_NEW_RUNTIME_RPC — the book consumes only fills already drained from the chain source and rows already walked by it.
 * Side-effects: none
 * Links: poly-target-position-book (poly hub atom), work/items/bug.5074
 * @public
 */

import type { Fill } from "@cogni/poly-market-provider";

import { positionCostUsdc } from "../planner/position-cost";
import type {
	TargetConditionPositionView,
	TargetConditionTokenPosition,
} from "../planner/types";

/** A snapshot older than this is unavailable: the view falls back to the Data API. */
export const BOOK_MAX_SNAPSHOT_AGE_MS = 180_000;
/** Retained fills older than this are dropped; their token is unavailable until a row covers them. */
export const BOOK_RETENTION_MS = 15 * 60_000;
/** Watermark for a row with no `last_event_at`: capture time minus this lag margin. Also the wall-clock-fill cover margin. */
export const BOOK_NULL_WATERMARK_MARGIN_S = 15;
/** A token absent from a snapshot keeps its retained fills this long past its newest fill (Data API positions lag the chain). */
export const BOOK_ABSENT_EVICTION_MARGIN_S = 90;
/** Bounded recent `fill_id` set used to drop a fill drained twice. */
const DEDUPE_CAP = 1000;
const SIZE_EPSILON = 1e-9;
/** A row `last_event_at` later than capture by more than this is not a real trade time. */
const WATERMARK_FUTURE_TOLERANCE_S = 5;
/** Folded-versus-row relative tolerance for the fidelity comparison. */
const FIDELITY_TOLERANCE = 0.02;

/** Chain order of a fill: block, then log position inside the block. */
export interface BookFillKey {
	block_number: number;
	log_index: number;
}

/** One target fill as the book keeps it. */
export interface BookFill extends BookFillKey {
	fill_id: string;
	token_id: string;
	condition_id: string;
	side: "BUY" | "SELL";
	price: number;
	size_usdc: number;
	/** Block time, epoch seconds. For a wall-clock fill this is arrival time, an upper bound only. */
	time_s: number;
	/** The chain source could not fetch the block and stamped arrival time instead. */
	wallclock: boolean;
}

/** One value-bearing Data API position row, in the units the book folds. */
export interface BookRow {
	token_id: string;
	condition_id: string;
	size_shares: number;
	/** Ex-fee cost basis (`entry_cost_usdc`). */
	cost_usdc: number;
	current_value_usdc: number;
	current_price: number | null;
	/** Epoch seconds of the token's latest trade, or null when the wire row omits it. */
	last_event_at_s: number | null;
}

/** Structural subset of `PolymarketUserPosition` the mapper reads (the book never imports the adapter). */
export interface SnapshotPositionInput {
	asset: string;
	conditionId: string;
	size: number;
	avgPrice: number;
	/** `entry_cost_usdc`, ex-fee. */
	initialValue: number;
	currentValue: number;
	curPrice: number;
	lastEventAt?: number | null | undefined;
}

export function bookRowFromPosition(p: SnapshotPositionInput): BookRow {
	return {
		token_id: p.asset,
		condition_id: p.conditionId.toLowerCase(),
		size_shares: Math.max(0, p.size),
		cost_usdc: positionCostUsdc(p),
		current_value_usdc: Math.max(0, p.currentValue),
		current_price: Number.isFinite(p.curPrice) ? p.curPrice : null,
		last_event_at_s:
			typeof p.lastEventAt === "number" && Number.isFinite(p.lastEventAt)
				? p.lastEventAt
				: null,
	};
}

/** Map a chain `Fill` to a book fill; null when it lacks the chain coordinates the book orders by. */
export function bookFillFromFill(fill: Fill): BookFill | null {
	const a = fill.attributes;
	const asset = a?.asset;
	const conditionId = a?.condition_id;
	// Only a non-negative integer, or a digit string: `Number(null)` is 0 and
	// must never become block 0.
	const rawBlock = a?.block_number;
	const block =
		typeof rawBlock === "number"
			? rawBlock
			: typeof rawBlock === "string" && /^\d+$/.test(rawBlock)
				? Number(rawBlock)
				: Number.NaN;
	const logIndex = a?.log_index;
	const timeMs = Date.parse(fill.observed_at);
	if (
		typeof asset !== "string" ||
		asset.length === 0 ||
		typeof conditionId !== "string" ||
		conditionId.length === 0 ||
		!Number.isSafeInteger(block) ||
		block < 0 ||
		typeof logIndex !== "number" ||
		!Number.isSafeInteger(logIndex) ||
		Number.isNaN(timeMs) ||
		!(fill.price > 0) ||
		!(fill.size_usdc > 0)
	) {
		return null;
	}
	return {
		fill_id: fill.fill_id,
		token_id: asset,
		condition_id: conditionId.toLowerCase(),
		side: fill.side,
		price: fill.price,
		size_usdc: fill.size_usdc,
		block_number: block,
		log_index: logIndex,
		time_s: Math.floor(timeMs / 1000),
		wallclock: a?.observed_at_source === "wallclock",
	};
}

interface TokenState {
	token_id: string;
	condition_id: string;
	row: BookRow | null;
	/** Row watermark, epoch seconds: the row already contains every fill at or before it. */
	watermark_s: number | null;
	/** Capture second (walk start) of the snapshot that supplied `row`. */
	row_captured_s: number | null;
	/** Retained fills newer than the row, in chain order. */
	fills: BookFill[];
	/** Block time of the newest fill the book ever applied for this token (survives pruning). */
	newest_fill_time_s: number | null;
	/** Newest fill time dropped by the retention cap; the token is unavailable until a row covers it. */
	truncated_through_s: number | null;
	/** The token first appeared via a fill while a snapshot was already held, so zero is a valid fold base. */
	warm_start: boolean;
}

export type TargetBookUnavailableReason =
	| "no_snapshot"
	| "snapshot_stale"
	| "wallclock_fill"
	| "retention_cap"
	| "no_price";

export type TargetBookView =
	| {
			status: "available";
			view: TargetConditionPositionView;
			/** `now - snapshot capture`. */
			book_age_ms: number;
			/** Tokens whose snapshot row already contains fills after the deciding fill. */
			rows_after_fill: number;
	  }
	| { status: "unavailable"; reason: TargetBookUnavailableReason };

export interface TargetBookReconcile {
	tokens_adopted: number;
	/** Rows kept as held because the incoming watermark was older. */
	tokens_stale_rejected: number;
	tokens_evicted: number;
	/** Tokens evicted earlier that appear in this snapshot: the eviction margin was too short. */
	tokens_reappeared: number;
	/** Retained fills dropped as included in a row where fill time equals the watermark. */
	ties: number;
	/** Rows with no usable `last_event_at` (absent, or more than 5s after capture). */
	null_watermarks: number;
	/** Rows whose watermark is after the newest fill the book applied for the token: fills the book never saw. */
	rows_including_later_fills: number;
	/** Falsifier 2: tokens whose folded old state (old row or warm zero, plus retained fills through the new row's `last_event_at` second) was compared with the new row. */
	comparisons: number;
	/** Comparisons where folded size or cost differs from the new row by more than 2%. */
	mismatches: number;
	/** Not compared: a held row whose state and watermark did not change since the last walk. */
	skipped_unchanged: number;
	/** Not compared: no prior row and the book was not warm before the token's first fill. */
	skipped_cold: number;
	/** Not compared: a wall-clock fill sits in the fold range. */
	skipped_wallclock: number;
	/** Not compared: retention dropped fills the new row does not yet cover. */
	skipped_truncated: number;
	/** Conditions (2+ tokens, all comparable, at least one changed) checked for a dominant-token change. */
	dominant_checks: number;
	/** Checked conditions whose highest-cost token differs between the folded state and the new snapshot. */
	dominant_flips: number;
	tokens_held: number;
	retained_fills: number;
}

export interface TargetFillBook {
	/** `included` = the held row already contains the fill; `duplicate` = seen before. */
	applyFill(
		fill: BookFill,
		now_ms: number,
	): "applied" | "included" | "duplicate";
	/** Apply a drained batch, then bound retention across all tokens once. */
	applyFills(fills: readonly BookFill[], now_ms: number): void;
	/** `captured_ms` is the walk START time. Returns null for a snapshot older than the one held. */
	adoptSnapshot(args: {
		rows: BookRow[];
		captured_ms: number;
		now_ms: number;
	}): TargetBookReconcile | null;
	viewAsOf(args: {
		condition_id: string;
		fill: BookFill;
		now_ms: number;
	}): TargetBookView;
	/** Sum of the snapshot's `current_value`; undefined when no fresh snapshot is held. */
	portfolioValue(
		now_ms: number,
	): { value_usdc: number; observed_at_ms: number } | undefined;
	/** Current memory footprint, for the reconcile line and bound tests. */
	stats(): { tokens_held: number; retained_fills: number };
}

function compareKey(a: BookFillKey, b: BookFillKey): number {
	return a.block_number - b.block_number || a.log_index - b.log_index;
}

/**
 * Is `fill` already contained in the token's held row? A tie (same second)
 * counts as included. A wall-clock fill carries only an upper-bound time, so it
 * is covered only by a watermark, or by a snapshot capture that includes the
 * token, at least the lag margin after it.
 */
function isCovered(
	fill: BookFill,
	st: Pick<TokenState, "watermark_s" | "row_captured_s">,
): boolean {
	if (st.watermark_s === null) return false;
	if (!fill.wallclock) return fill.time_s <= st.watermark_s;
	const cover = fill.time_s + BOOK_NULL_WATERMARK_MARGIN_S;
	return (
		st.watermark_s >= cover ||
		(st.row_captured_s !== null && st.row_captured_s >= cover)
	);
}

/** Fold fills onto a base in chain order until `include` first fails. */
function foldFills(
	base: { size: number; cost: number },
	fills: readonly BookFill[],
	include: (fill: BookFill) => boolean,
): {
	size: number;
	cost: number;
	lastPrice: number | null;
	hitWallclock: boolean;
	/** Fills folded. */
	count: number;
} {
	let { size, cost } = base;
	let lastPrice: number | null = null;
	let count = 0;
	for (const f of fills) {
		if (!include(f)) break;
		if (f.wallclock) {
			return { size, cost, lastPrice, hitWallclock: true, count };
		}
		count += 1;
		const shares = f.size_usdc / f.price;
		if (f.side === "BUY") {
			size += shares;
			cost += f.size_usdc;
		} else {
			const avg = size > SIZE_EPSILON ? cost / size : 0;
			const sold = Math.min(shares, size);
			cost -= avg * sold;
			size -= sold;
		}
		lastPrice = f.price;
	}
	return { size, cost, lastPrice, hitWallclock: false, count };
}

function withinTolerance(folded: number, actual: number): boolean {
	return (
		Math.abs(folded - actual) <=
		Math.max(FIDELITY_TOLERANCE * Math.abs(actual), 1e-6)
	);
}

/** Highest-cost token (ties: smaller token id), as the planner picks dominant by max cost. */
function dominantToken(
	pairs: ReadonlyArray<{ token: string; folded: number; next: number }>,
	side: "folded" | "next",
): string | null {
	let best: { token: string; cost: number } | null = null;
	for (const p of pairs) {
		const cost = p[side];
		if (
			best === null ||
			cost > best.cost ||
			(cost === best.cost && p.token < best.token)
		) {
			best = { token: p.token, cost };
		}
	}
	return best?.token ?? null;
}

function newTokenState(
	tokenId: string,
	conditionId: string,
	warmStart: boolean,
): TokenState {
	return {
		token_id: tokenId,
		condition_id: conditionId,
		row: null,
		watermark_s: null,
		row_captured_s: null,
		fills: [],
		newest_fill_time_s: null,
		truncated_through_s: null,
		warm_start: warmStart,
	};
}

export function createTargetFillBook(): TargetFillBook {
	const tokens = new Map<string, TokenState>();
	const seenFillIds = new Set<string>();
	const evicted = new Map<string, number>();
	let snapshot: { captured_ms: number; portfolio_value_usdc: number } | null =
		null;

	function pruneByRetention(st: TokenState, now_ms: number): void {
		const cutoffS = (now_ms - BOOK_RETENTION_MS) / 1000;
		if (st.fills.every((f) => f.time_s >= cutoffS)) return;
		const kept: BookFill[] = [];
		for (const f of st.fills) {
			if (f.time_s >= cutoffS) kept.push(f);
			else
				st.truncated_through_s = Math.max(
					st.truncated_through_s ?? 0,
					f.time_s,
				);
		}
		st.fills = kept;
	}

	function footprint(): { tokens_held: number; retained_fills: number } {
		let retained = 0;
		for (const st of tokens.values()) retained += st.fills.length;
		return { tokens_held: tokens.size, retained_fills: retained };
	}

	function pruneAll(now_ms: number): void {
		// Walks can fail for a long time while fills keep arriving: bound every
		// token, not only the one touched.
		for (const t of tokens.values()) pruneByRetention(t, now_ms);
	}

	function applyOne(fill: BookFill): "applied" | "included" | "duplicate" {
		{
			if (seenFillIds.has(fill.fill_id)) return "duplicate";
			seenFillIds.add(fill.fill_id);
			if (seenFillIds.size > DEDUPE_CAP) {
				const oldest = seenFillIds.values().next().value;
				if (oldest !== undefined) seenFillIds.delete(oldest);
			}
			let st = tokens.get(fill.token_id);
			if (!st) {
				st = newTokenState(
					fill.token_id,
					fill.condition_id,
					snapshot !== null && !evicted.has(fill.token_id),
				);
				tokens.set(fill.token_id, st);
			}
			st.newest_fill_time_s = Math.max(st.newest_fill_time_s ?? 0, fill.time_s);
			if (isCovered(fill, st)) return "included";
			let i = st.fills.length;
			while (i > 0) {
				const prev = st.fills[i - 1];
				if (prev === undefined || compareKey(prev, fill) <= 0) break;
				i -= 1;
			}
			st.fills.splice(i, 0, fill);
			return "applied";
		}
	}

	return {
		applyFill(fill, now_ms) {
			const result = applyOne(fill);
			pruneAll(now_ms);
			return result;
		},

		applyFills(fills, now_ms) {
			for (const fill of fills) applyOne(fill);
			pruneAll(now_ms);
		},

		adoptSnapshot({ rows, captured_ms, now_ms }) {
			if (snapshot && captured_ms <= snapshot.captured_ms) return null;
			const capturedS = Math.floor(captured_ms / 1000);
			const stats: TargetBookReconcile = {
				tokens_adopted: 0,
				tokens_stale_rejected: 0,
				tokens_evicted: 0,
				tokens_reappeared: 0,
				ties: 0,
				null_watermarks: 0,
				rows_including_later_fills: 0,
				comparisons: 0,
				mismatches: 0,
				skipped_unchanged: 0,
				skipped_cold: 0,
				skipped_wallclock: 0,
				skipped_truncated: 0,
				dominant_checks: 0,
				dominant_flips: 0,
				tokens_held: 0,
				retained_fills: 0,
			};
			const present = new Set<string>();
			// Per condition: folded-vs-new cost of every comparable token, for the
			// dominant-token check. A condition with any uncomparable token is skipped.
			const conditions = new Map<
				string,
				{
					pairs: Array<{ token: string; folded: number; next: number }>;
					evaluable: boolean;
					changed: boolean;
				}
			>();
			let portfolio = 0;
			for (const row of rows) {
				present.add(row.token_id);
				portfolio += Math.max(0, row.current_value_usdc);
				if (evicted.delete(row.token_id)) stats.tokens_reappeared += 1;
				// A `last_event_at` after the capture (beyond clock skew) cannot be a
				// real trade time: treat the watermark as unknown.
				const lastEventAt =
					row.last_event_at_s !== null &&
					row.last_event_at_s <= capturedS + WATERMARK_FUTURE_TOLERANCE_S
						? row.last_event_at_s
						: null;
				if (lastEventAt === null) stats.null_watermarks += 1;
				const watermark =
					lastEventAt ?? capturedS - BOOK_NULL_WATERMARK_MARGIN_S;
				let st = tokens.get(row.token_id);
				if (!st) {
					st = newTokenState(row.token_id, row.condition_id, false);
					tokens.set(row.token_id, st);
				}
				let cond = conditions.get(row.condition_id);
				if (!cond) {
					cond = { pairs: [], evaluable: true, changed: false };
					conditions.set(row.condition_id, cond);
				}
				if (st.watermark_s !== null && watermark < st.watermark_s) {
					stats.tokens_stale_rejected += 1;
					cond.evaluable = false;
					continue;
				}
				// Falsifier 2, before the old row is replaced: fold the old state with
				// every retained fill through the end of the new row's last-event
				// second (a same-second group is never half counted) and compare.
				// Only a token that changed counts as a comparison, so quiet tokens
				// cannot dilute the mismatch rate; each skip has its own counter.
				if (lastEventAt === null) {
					cond.evaluable = false; // counted in `null_watermarks`
				} else if (st.truncated_through_s !== null) {
					stats.skipped_truncated += 1;
					cond.evaluable = false;
				} else {
					const base = st.row
						? { size: st.row.size_shares, cost: st.row.cost_usdc }
						: st.warm_start
							? { size: 0, cost: 0 }
							: null;
					if (!base) {
						stats.skipped_cold += 1;
						cond.evaluable = false;
					} else {
						const endS = Math.floor(lastEventAt);
						const folded = foldFills(base, st.fills, (f) => f.time_s <= endS);
						if (folded.hitWallclock) {
							stats.skipped_wallclock += 1;
							cond.evaluable = false;
						} else {
							cond.pairs.push({
								token: row.token_id,
								folded: folded.cost,
								next: row.cost_usdc,
							});
							const changed =
								folded.count > 0 ||
								st.row === null ||
								(st.watermark_s !== null && watermark > st.watermark_s);
							if (!changed) {
								stats.skipped_unchanged += 1;
							} else {
								cond.changed = true;
								stats.comparisons += 1;
								if (
									!withinTolerance(folded.size, row.size_shares) ||
									!withinTolerance(folded.cost, row.cost_usdc)
								) {
									stats.mismatches += 1;
								}
							}
						}
					}
				}
				st.row = row;
				st.condition_id = row.condition_id;
				st.watermark_s = watermark;
				st.row_captured_s = capturedS;
				const kept: BookFill[] = [];
				for (const f of st.fills) {
					if (isCovered(f, st)) {
						if (!f.wallclock && f.time_s === watermark) stats.ties += 1;
					} else {
						kept.push(f);
					}
				}
				st.fills = kept;
				if (
					st.truncated_through_s !== null &&
					watermark >= st.truncated_through_s
				) {
					st.truncated_through_s = null;
				}
				if (
					st.newest_fill_time_s !== null &&
					watermark > st.newest_fill_time_s
				) {
					stats.rows_including_later_fills += 1;
				}
				pruneByRetention(st, now_ms);
				stats.tokens_adopted += 1;
			}
			for (const cond of conditions.values()) {
				if (!cond.evaluable || !cond.changed || cond.pairs.length < 2) continue;
				stats.dominant_checks += 1;
				if (
					dominantToken(cond.pairs, "folded") !==
					dominantToken(cond.pairs, "next")
				) {
					stats.dominant_flips += 1;
				}
			}
			// The snapshot is complete: a token it omits holds no value. Its row goes
			// now; fills that may not have reached the Data API yet stay until the
			// eviction margin passes.
			for (const [tokenId, st] of tokens) {
				if (present.has(tokenId)) continue;
				st.row = null;
				st.watermark_s = null;
				st.row_captured_s = null;
				// Retained fills are only those after the dropped row: zero is no longer a valid fold base.
				st.warm_start = false;
				pruneByRetention(st, now_ms);
				const newest = st.fills.at(-1);
				if (
					newest === undefined ||
					capturedS - BOOK_ABSENT_EVICTION_MARGIN_S > newest.time_s
				) {
					tokens.delete(tokenId);
					evicted.set(tokenId, now_ms);
					stats.tokens_evicted += 1;
				}
			}
			for (const [tokenId, at] of evicted) {
				if (now_ms - at > BOOK_RETENTION_MS) evicted.delete(tokenId);
			}
			snapshot = { captured_ms, portfolio_value_usdc: portfolio };
			return { ...stats, ...footprint() };
		},

		viewAsOf({ condition_id, fill, now_ms }) {
			if (!snapshot) return { status: "unavailable", reason: "no_snapshot" };
			const ageMs = now_ms - snapshot.captured_ms;
			if (ageMs > BOOK_MAX_SNAPSHOT_AGE_MS) {
				return { status: "unavailable", reason: "snapshot_stale" };
			}
			const conditionId = condition_id.toLowerCase();
			const out: TargetConditionTokenPosition[] = [];
			let rowsAfterFill = 0;
			for (const st of tokens.values()) {
				if (st.condition_id !== conditionId) continue;
				if (
					st.truncated_through_s !== null &&
					(st.watermark_s === null || st.watermark_s < st.truncated_through_s)
				) {
					return { status: "unavailable", reason: "retention_cap" };
				}
				const folded = foldFills(
					{
						size: st.row?.size_shares ?? 0,
						cost: st.row?.cost_usdc ?? 0,
					},
					st.fills,
					(f) => compareKey(f, fill) <= 0,
				);
				if (folded.hitWallclock) {
					return { status: "unavailable", reason: "wallclock_fill" };
				}
				if (st.watermark_s !== null && st.watermark_s > fill.time_s) {
					rowsAfterFill += 1;
				}
				if (folded.size <= SIZE_EPSILON) continue;
				// Value is never 0 for a held size: chain fill price, else the row's
				// price, else the view is unavailable. The planner does not read it.
				const price = folded.lastPrice ?? st.row?.current_price ?? null;
				if (price === null || !(price > 0)) {
					return { status: "unavailable", reason: "no_price" };
				}
				out.push({
					token_id: st.token_id,
					size_shares: folded.size,
					cost_usdc: Math.max(0, folded.cost),
					current_value_usdc: folded.size * price,
				});
			}
			out.sort((x, y) => (x.token_id < y.token_id ? -1 : 1));
			return {
				status: "available",
				view: { condition_id, tokens: out },
				book_age_ms: ageMs,
				rows_after_fill: rowsAfterFill,
			};
		},

		portfolioValue(now_ms) {
			if (!snapshot) return undefined;
			if (now_ms - snapshot.captured_ms > BOOK_MAX_SNAPSHOT_AGE_MS) {
				return undefined;
			}
			return {
				value_usdc: snapshot.portfolio_value_usdc,
				observed_at_ms: snapshot.captured_ms,
			};
		},

		stats: footprint,
	};
}
