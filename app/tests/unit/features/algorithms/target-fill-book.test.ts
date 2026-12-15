// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { Fill } from "@cogni/poly-market-provider";
import { PolymarketDataApiClient } from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";
import {
	BOOK_ABSENT_EVICTION_MARGIN_S,
	BOOK_MAX_SNAPSHOT_AGE_MS,
	BOOK_NULL_WATERMARK_MARGIN_S,
	BOOK_RETENTION_MS,
	type BookFill,
	type BookRow,
	bookFillFromFill,
	bookRowFromPosition,
	createTargetFillBook,
} from "@/features/algorithms/copy-trade/runtime";

const CONDITION = "0xabc";
const TOKEN = "token-yes";
const OTHER = "token-no";

let seq = 0;
function fill(over: Partial<BookFill> = {}): BookFill {
	seq += 1;
	return {
		fill_id: `chain:0x${seq}:0:BUY`,
		token_id: TOKEN,
		condition_id: CONDITION,
		side: "BUY",
		price: 0.5,
		size_usdc: 5,
		block_number: 1000 + seq,
		log_index: 0,
		time_s: 1000,
		wallclock: false,
		...over,
	};
}

function row(over: Partial<BookRow> = {}): BookRow {
	return {
		token_id: TOKEN,
		condition_id: CONDITION,
		size_shares: 10,
		cost_usdc: 4,
		current_value_usdc: 6,
		current_price: 0.6,
		last_event_at_s: 500,
		...over,
	};
}

const T0 = 1_000_000; // ms; capture time of the first snapshot in most cases

function available(
	book: ReturnType<typeof createTargetFillBook>,
	deciding: BookFill,
	now_ms = T0,
) {
	const view = book.viewAsOf({
		condition_id: CONDITION,
		fill: deciding,
		now_ms,
	});
	if (view.status !== "available") {
		throw new Error(`expected available, got ${view.reason}`);
	}
	return view;
}

function token(view: ReturnType<typeof available>, id = TOKEN) {
	return view.view.tokens.find((t) => t.token_id === id);
}

describe("target-fill-book reducer", () => {
	it("applies fills on arrival, before any snapshot, and a new token is valued from its fills alone", () => {
		const book = createTargetFillBook();
		const f1 = fill({ size_usdc: 5, price: 0.5, time_s: 995 });
		expect(book.applyFill(f1, T0)).toBe("applied");
		// Unavailable until a complete snapshot exists: the caller falls back.
		expect(
			book.viewAsOf({ condition_id: CONDITION, fill: f1, now_ms: T0 }),
		).toEqual({ status: "unavailable", reason: "no_snapshot" });

		// First snapshot does not hold the new token at all (Data API lag).
		book.adoptSnapshot({ rows: [], captured_ms: T0, now_ms: T0 });
		const view = available(book, f1);
		expect(token(view)).toEqual({
			token_id: TOKEN,
			size_shares: 10,
			cost_usdc: 5,
			current_value_usdc: 5, // 10 shares x newest fill price 0.5
		});
	});

	it("drops a duplicate fill_id", () => {
		const book = createTargetFillBook();
		const f = fill();
		expect(book.applyFill(f, T0)).toBe("applied");
		expect(book.applyFill({ ...f }, T0)).toBe("duplicate");
	});

	it("merges by watermark: fills at or before last_event_at are in the row, later fills fold on top", () => {
		const book = createTargetFillBook();
		const early = fill({ time_s: 499, size_usdc: 100 });
		const late = fill({ time_s: 501, size_usdc: 5, price: 0.5 });
		book.applyFill(early, T0);
		book.applyFill(late, T0);
		const reconcile = book.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: T0,
			now_ms: T0,
		});
		expect(reconcile).toMatchObject({ tokens_adopted: 1, retained_fills: 1 });
		const t = token(available(book, late));
		// row 10 sh / $4 + late BUY (5 USDC / 0.5 = 10 sh); `early` is NOT double counted.
		expect(t?.size_shares).toBeCloseTo(20);
		expect(t?.cost_usdc).toBeCloseTo(9);
	});

	it("is as-of the deciding fill: a later retained fill never leaks into an earlier decision", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		const first = fill({ time_s: 600, size_usdc: 5, price: 0.5 });
		const second = fill({ time_s: 601, size_usdc: 50, price: 0.5 });
		// Interleaved ticks apply the later fill before the earlier decision runs.
		book.applyFill(second, T0);
		book.applyFill(first, T0);
		expect(token(available(book, first))?.cost_usdc).toBeCloseTo(9);
		expect(token(available(book, second))?.cost_usdc).toBeCloseTo(59);
	});

	it("orders fills inside one block by log_index", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		const a = fill({ block_number: 2000, log_index: 7, size_usdc: 5 });
		const b = fill({ block_number: 2000, log_index: 3, size_usdc: 50 });
		book.applyFill(a, T0);
		book.applyFill(b, T0);
		// Deciding on `b` (log 3) must not include `a` (log 7).
		expect(token(available(book, b))?.cost_usdc).toBeCloseTo(54);
	});

	it("counts a same-second tie as included in the row and logs it", () => {
		const book = createTargetFillBook();
		const tied = fill({ time_s: 500, size_usdc: 100 });
		book.applyFill(tied, T0);
		const reconcile = book.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: T0,
			now_ms: T0,
		});
		expect(reconcile?.ties).toBe(1);
		expect(token(available(book, tied))?.cost_usdc).toBeCloseTo(4);
		// A tied fill arriving after the row is also treated as included.
		expect(book.applyFill(fill({ time_s: 500 }), T0)).toBe("included");
	});

	it("never adopts a row whose watermark is older than the row already held", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 700, size_shares: 30, cost_usdc: 12 })],
			captured_ms: T0,
			now_ms: T0,
		});
		const reconcile = book.adoptSnapshot({
			rows: [row({ last_event_at_s: 600, size_shares: 1, cost_usdc: 1 })],
			captured_ms: T0 + 60_000,
			now_ms: T0 + 60_000,
		});
		expect(reconcile).toMatchObject({
			tokens_adopted: 0,
			tokens_stale_rejected: 1,
		});
		const t = token(available(book, fill({ time_s: 700 }), T0 + 60_000));
		expect(t?.size_shares).toBe(30);
		// An equal watermark IS adopted (newer capture of the same state).
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 700, size_shares: 31, cost_usdc: 13 })],
			captured_ms: T0 + 120_000,
			now_ms: T0 + 120_000,
		});
		expect(
			token(available(book, fill({ time_s: 700 }), T0 + 120_000))?.size_shares,
		).toBe(31);
	});

	it("ignores a snapshot older than the one held", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		expect(
			book.adoptSnapshot({ rows: [], captured_ms: T0 - 1, now_ms: T0 }),
		).toBeNull();
	});

	it("uses capture time minus the null-watermark margin when last_event_at is null, and counts it", () => {
		const book = createTargetFillBook();
		const capturedS = Math.floor(T0 / 1000);
		const covered = fill({ time_s: capturedS - BOOK_NULL_WATERMARK_MARGIN_S });
		const retained = fill({
			time_s: capturedS - BOOK_NULL_WATERMARK_MARGIN_S + 1,
			size_usdc: 5,
		});
		book.applyFill(covered, T0);
		book.applyFill(retained, T0);
		const reconcile = book.adoptSnapshot({
			rows: [row({ last_event_at_s: null })],
			captured_ms: T0,
			now_ms: T0,
		});
		expect(reconcile).toMatchObject({ null_watermarks: 1, retained_fills: 1 });
		expect(token(available(book, retained))?.cost_usdc).toBeCloseTo(9);
	});

	it("keeps an absent token's fills for 90s past its newest fill, then evicts it and counts a reappearance", () => {
		const book = createTargetFillBook();
		const f = fill({ time_s: 1000, size_usdc: 5 });
		book.applyFill(f, 1_000_000);
		const within = book.adoptSnapshot({
			rows: [],
			captured_ms: (1000 + BOOK_ABSENT_EVICTION_MARGIN_S) * 1000,
			now_ms: (1000 + BOOK_ABSENT_EVICTION_MARGIN_S) * 1000,
		});
		expect(within).toMatchObject({ tokens_evicted: 0, retained_fills: 1 });
		expect(
			token(available(book, f, (1000 + BOOK_ABSENT_EVICTION_MARGIN_S) * 1000)),
		).toBeDefined();

		const past = (1000 + BOOK_ABSENT_EVICTION_MARGIN_S + 1) * 1000;
		const after = book.adoptSnapshot({
			rows: [],
			captured_ms: past,
			now_ms: past,
		});
		expect(after).toMatchObject({ tokens_evicted: 1, retained_fills: 0 });

		const back = book.adoptSnapshot({
			rows: [row({ last_event_at_s: 1000 })],
			captured_ms: past + 60_000,
			now_ms: past + 60_000,
		});
		expect(back).toMatchObject({ tokens_adopted: 1, tokens_reappeared: 1 });
	});

	it("drops a held row when a complete snapshot omits the token (absent means zero)", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		book.adoptSnapshot({
			rows: [row({ token_id: OTHER })],
			captured_ms: T0 + 60_000,
			now_ms: T0 + 60_000,
		});
		const v = available(book, fill({ time_s: 2000 }), T0 + 60_000);
		expect(token(v)).toBeUndefined();
		expect(token(v, OTHER)).toBeDefined();
	});

	it("prunes retained fills past 15 minutes and makes the token unavailable until a row covers them", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: T0,
			now_ms: T0,
		});
		const old = fill({ time_s: 1000 });
		book.applyFill(old, T0);
		expect(available(book, old)).toBeDefined();

		const later = T0 + BOOK_RETENTION_MS + 60_000;
		// Snapshot keeps the stale watermark: the dropped fill is not covered.
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: later,
			now_ms: later,
		});
		expect(
			book.viewAsOf({ condition_id: CONDITION, fill: old, now_ms: later }),
		).toEqual({ status: "unavailable", reason: "retention_cap" });

		// A row whose watermark covers the dropped fill restores availability.
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 1500 })],
			captured_ms: later + 60_000,
			now_ms: later + 60_000,
		});
		expect(available(book, old, later + 60_000)).toBeDefined();
	});

	it("is unavailable when the snapshot is older than 180s, and so is the portfolio value", () => {
		const book = createTargetFillBook();
		const f = fill();
		book.adoptSnapshot({
			rows: [
				row({ current_value_usdc: 6 }),
				row({ token_id: OTHER, current_value_usdc: 4 }),
			],
			captured_ms: T0,
			now_ms: T0,
		});
		const edge = T0 + BOOK_MAX_SNAPSHOT_AGE_MS;
		expect(available(book, f, edge).book_age_ms).toBe(BOOK_MAX_SNAPSHOT_AGE_MS);
		expect(book.portfolioValue(edge)).toEqual({
			value_usdc: 10,
			observed_at_ms: T0,
		});
		expect(
			book.viewAsOf({ condition_id: CONDITION, fill: f, now_ms: edge + 1 }),
		).toEqual({ status: "unavailable", reason: "snapshot_stale" });
		expect(book.portfolioValue(edge + 1)).toBeUndefined();
	});

	it("treats a wall-clock fill as unavailable until a row covers it plus the lag margin", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: T0,
			now_ms: T0,
		});
		const wall = fill({ time_s: 1000, wallclock: true });
		expect(book.applyFill(wall, T0)).toBe("applied");
		expect(
			book.viewAsOf({ condition_id: CONDITION, fill: wall, now_ms: T0 }),
		).toEqual({ status: "unavailable", reason: "wallclock_fill" });

		// Captured and watermarked one second short of the cover margin.
		const short = (1000 + BOOK_NULL_WATERMARK_MARGIN_S - 1) * 1000;
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 1000 + BOOK_NULL_WATERMARK_MARGIN_S - 1 })],
			captured_ms: short,
			now_ms: short,
		});
		expect(
			book.viewAsOf({ condition_id: CONDITION, fill: wall, now_ms: short }),
		).toMatchObject({ status: "unavailable", reason: "wallclock_fill" });

		const enough = (1000 + BOOK_NULL_WATERMARK_MARGIN_S) * 1000;
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 1000 + BOOK_NULL_WATERMARK_MARGIN_S })],
			captured_ms: enough,
			now_ms: enough,
		});
		expect(available(book, wall, enough)).toBeDefined();
	});

	it("reduces cost at average cost on a SELL and drops a fully sold token", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({
			rows: [row({ size_shares: 10, cost_usdc: 4 })],
			captured_ms: T0,
			now_ms: T0,
		});
		const half = fill({
			side: "SELL",
			price: 0.5,
			size_usdc: 2.5,
			time_s: 600,
		}); // 5 shares
		book.applyFill(half, T0);
		const t = token(available(book, half));
		expect(t?.size_shares).toBeCloseTo(5);
		expect(t?.cost_usdc).toBeCloseTo(2);

		const rest = fill({
			side: "SELL",
			price: 0.5,
			size_usdc: 2.5,
			time_s: 601,
		});
		book.applyFill(rest, T0);
		expect(token(available(book, rest))).toBeUndefined();
	});

	it("takes cost from ex-fee entry_cost_usdc and adds ex-fee notional per BUY (fee-bearing fixture)", async () => {
		// Wire row: entry cost $50 held, $1.50 of fees => total_cost_usdc $51.50.
		const client = new PolymarketDataApiClient({
			fetch: vi.fn(
				async () =>
					({
						ok: true,
						status: 200,
						statusText: "OK",
						json: async () => ({
							data: [
								{
									proxy_wallet: "0x9f2fe025f84839ca81dd8e0338892605702d2ca8",
									token_id: TOKEN,
									condition_id: CONDITION,
									current_size: 100,
									avg_price: 0.5,
									entry_cost_usdc: 50,
									entry_fees_usdc: 1.5,
									total_cost_usdc: 51.5,
									total_size: 100,
									current_value: 60,
									unrealized_pnl: 10,
									total_pnl: 10,
									percent_pnl: 20,
									realized_pnl: 0,
									percent_realized_pnl: 0,
									current_price: 0.6,
									last_event_at: 500,
									outcome: "Yes",
									outcome_index: 0,
									opposite_outcome: "No",
									opposite_token_id: OTHER,
									status: "OPEN",
									redeemable: false,
								},
							],
							pagination: {
								has_more: false,
								limit: 20,
								offset: 0,
								next_cursor: null,
							},
						}),
					}) as unknown as Response,
			),
		});
		const { rows } = await client.listUserPositions(
			"0x9f2fe025f84839ca81dd8e0338892605702d2ca8",
		);
		const wire = rows[0];
		if (!wire) throw new Error("expected one position");
		const mapped = bookRowFromPosition(wire);
		expect(mapped).toMatchObject({
			cost_usdc: 50,
			size_shares: 100,
			current_price: 0.6,
			last_event_at_s: 500,
		});

		const book = createTargetFillBook();
		book.adoptSnapshot({ rows: [mapped], captured_ms: T0, now_ms: T0 });
		const buy = fill({ size_usdc: 10, price: 0.5, time_s: 600 });
		book.applyFill(buy, T0);
		const t = token(available(book, buy));
		expect(t?.cost_usdc).toBeCloseTo(60); // 50 + 10 notional, never 51.5 + ...
		expect(t?.size_shares).toBeCloseTo(120);
	});

	it("never reports a held value of 0: newest fill price, else row price, else unavailable", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({
			rows: [
				row({ size_shares: 10, current_price: 0.6, current_value_usdc: 6 }),
			],
			captured_ms: T0,
			now_ms: T0,
		});
		// No retained fill: priced from the row.
		expect(
			token(available(book, fill({ time_s: 400 })))?.current_value_usdc,
		).toBeCloseTo(6);
		// A retained fill: priced from the chain fill.
		const f = fill({ time_s: 600, price: 0.8, size_usdc: 8 }); // +10 shares
		book.applyFill(f, T0);
		expect(token(available(book, f))?.current_value_usdc).toBeCloseTo(16);

		// No row price and no fill price: unavailable, never 0.
		const bare = createTargetFillBook();
		bare.adoptSnapshot({
			rows: [row({ current_price: null })],
			captured_ms: T0,
			now_ms: T0,
		});
		expect(
			bare.viewAsOf({
				condition_id: CONDITION,
				fill: fill({ time_s: 400 }),
				now_ms: T0,
			}),
		).toEqual({ status: "unavailable", reason: "no_price" });
	});

	it("flags rows that already include fills after the deciding fill and rows ahead of what the book saw", () => {
		const book = createTargetFillBook();
		const seen = fill({ time_s: 600 });
		book.applyFill(seen, T0);
		const reconcile = book.adoptSnapshot({
			rows: [row({ last_event_at_s: 700 })],
			captured_ms: T0,
			now_ms: T0,
		});
		// The row's watermark (700) is after the newest fill the book applied (600).
		expect(reconcile?.rows_including_later_fills).toBe(1);
		// Deciding on `seen`: the row already contains later fills.
		expect(available(book, seen).rows_after_fill).toBe(1);
	});
});

describe("target-fill-book fidelity comparison (falsifier 2)", () => {
	it("counts a match when the folded old state equals the new row", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		book.applyFill(fill({ time_s: 600, size_usdc: 5, price: 0.5 }), T0);
		const r = book.adoptSnapshot({
			rows: [row({ size_shares: 20, cost_usdc: 9, last_event_at_s: 600 })],
			captured_ms: T0 + 60_000,
			now_ms: T0 + 60_000,
		});
		expect(r).toMatchObject({ comparisons: 1, mismatches: 0 });
	});

	it("tolerates 2% and flags a larger size or cost gap as a mismatch", () => {
		const cases: Array<[number, number, number]> = [
			[20.3, 9.1, 0],
			[25, 9, 1],
			[20, 12, 1],
		];
		for (const [size, cost, mismatches] of cases) {
			const book = createTargetFillBook();
			book.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
			book.applyFill(fill({ time_s: 600 }), T0);
			expect(
				book.adoptSnapshot({
					rows: [
						row({ size_shares: size, cost_usdc: cost, last_event_at_s: 600 }),
					],
					captured_ms: T0 + 60_000,
					now_ms: T0 + 60_000,
				}),
			).toMatchObject({ comparisons: 1, mismatches });
		}
	});

	it("folds only fills through the end of the new row's last_event_at second", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		book.applyFill(fill({ time_s: 600, size_usdc: 5 }), T0);
		book.applyFill(fill({ time_s: 600, size_usdc: 5 }), T0); // same-second group
		book.applyFill(fill({ time_s: 601, size_usdc: 50 }), T0); // after the row
		const r = book.adoptSnapshot({
			rows: [row({ size_shares: 30, cost_usdc: 14, last_event_at_s: 600 })],
			captured_ms: T0 + 60_000,
			now_ms: T0 + 60_000,
		});
		expect(r).toMatchObject({ comparisons: 1, mismatches: 0 });
	});

	it("skips a token with no prior row unless the book was warm before its first fill", () => {
		// Cold: the fill arrived before any snapshot existed.
		const cold = createTargetFillBook();
		cold.applyFill(fill({ time_s: 600, size_usdc: 5, price: 0.5 }), T0);
		expect(
			cold.adoptSnapshot({
				rows: [row({ size_shares: 10, cost_usdc: 5, last_event_at_s: 600 })],
				captured_ms: T0,
				now_ms: T0,
			}),
		).toMatchObject({ comparisons: 0, mismatches: 0 });

		// Warm: a snapshot was held, then the token's first fill arrived.
		const warm = createTargetFillBook();
		warm.adoptSnapshot({ rows: [], captured_ms: T0, now_ms: T0 });
		warm.applyFill(fill({ time_s: 600, size_usdc: 5, price: 0.5 }), T0);
		expect(
			warm.adoptSnapshot({
				rows: [row({ size_shares: 10, cost_usdc: 5, last_event_at_s: 600 })],
				captured_ms: T0 + 60_000,
				now_ms: T0 + 60_000,
			}),
		).toMatchObject({ comparisons: 1, mismatches: 0 });

		// A token first seen in a snapshot has no prior state at all.
		const fresh = createTargetFillBook();
		expect(
			fresh.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 }),
		).toMatchObject({ comparisons: 0 });
	});

	it("skips null watermarks and wall-clock fills", () => {
		const nullWm = createTargetFillBook();
		nullWm.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		nullWm.applyFill(fill({ time_s: 600 }), T0);
		expect(
			nullWm.adoptSnapshot({
				rows: [row({ last_event_at_s: null })],
				captured_ms: T0 + 60_000,
				now_ms: T0 + 60_000,
			}),
		).toMatchObject({ comparisons: 0, null_watermarks: 1 });

		const wall = createTargetFillBook();
		wall.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		wall.applyFill(fill({ time_s: 1000, wallclock: true }), T0);
		expect(
			wall.adoptSnapshot({
				rows: [row({ size_shares: 99, last_event_at_s: 1010 })],
				captured_ms: T0 + 10_000,
				now_ms: T0 + 10_000,
			}),
		).toMatchObject({ comparisons: 0, mismatches: 0 });
	});
});

describe("target-fill-book watermark and retention hardening", () => {
	it("treats a last_event_at more than 5s after capture as a null watermark", () => {
		const book = createTargetFillBook();
		const capturedS = Math.floor(T0 / 1000);
		const covered = fill({ time_s: capturedS - BOOK_NULL_WATERMARK_MARGIN_S });
		const retained = fill({ time_s: capturedS });
		book.applyFill(covered, T0);
		book.applyFill(retained, T0);
		const r = book.adoptSnapshot({
			rows: [row({ last_event_at_s: capturedS + 6 })],
			captured_ms: T0,
			now_ms: T0,
		});
		// Watermark falls back to capture - 15s: `covered` is dropped, `retained`
		// kept (a trusted future watermark would have swallowed both).
		expect(r).toMatchObject({ null_watermarks: 1, retained_fills: 1 });
		// Exactly 5s ahead is tolerated as a real watermark.
		const ok = createTargetFillBook();
		expect(
			ok.adoptSnapshot({
				rows: [row({ last_event_at_s: capturedS + 5 })],
				captured_ms: T0,
				now_ms: T0,
			}),
		).toMatchObject({ null_watermarks: 0 });
	});

	it("bounds retained fills across every token when walks stop succeeding", () => {
		const book = createTargetFillBook();
		const t0 = 1_000_000;
		book.applyFill(fill({ token_id: "a", time_s: 1000 }), t0);
		book.applyFill(fill({ token_id: "b", time_s: 1001 }), t0);
		expect(book.stats().retained_fills).toBe(2);
		// No snapshot ever lands; an arrival for another token 16 min later
		// prunes the old tokens too.
		const later = t0 + BOOK_RETENTION_MS + 60_000;
		book.applyFill(
			fill({ token_id: "c", time_s: Math.floor(later / 1000) }),
			later,
		);
		expect(book.stats().retained_fills).toBe(1);
	});

	it("covers a wall-clock fill once a snapshot captured a margin later holds the token, even if the token is quiet", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: T0,
			now_ms: T0,
		});
		const wall = fill({ time_s: 1000, wallclock: true });
		book.applyFill(wall, T0);
		const tooEarly = (1000 + BOOK_NULL_WATERMARK_MARGIN_S - 1) * 1000;
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: tooEarly,
			now_ms: tooEarly,
		});
		expect(
			book.viewAsOf({ condition_id: CONDITION, fill: wall, now_ms: tooEarly }),
		).toEqual({ status: "unavailable", reason: "wallclock_fill" });

		const enough = (1000 + BOOK_NULL_WATERMARK_MARGIN_S) * 1000;
		book.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: enough,
			now_ms: enough,
		});
		expect(available(book, wall, enough)).toBeDefined();
		expect(book.stats().retained_fills).toBe(0);
	});
});

describe("bookFillFromFill", () => {
	function chainFill(attrs: Record<string, unknown>): Fill {
		return {
			target_wallet: "0x2005d16a00000000000000000000000000000000",
			fill_id: "chain:0x1:0:BUY",
			source: "chain",
			market_id: "prediction-market:polymarket:0xABC",
			outcome: "YES",
			side: "BUY",
			price: 0.5,
			size_usdc: 5,
			observed_at: "2026-10-07T00:00:00.000Z",
			attributes: {
				asset: "t1",
				condition_id: "0xABC",
				block_number: "1234",
				log_index: 3,
				...attrs,
			},
		};
	}

	it("maps a chain fill and lowercases the condition", () => {
		expect(bookFillFromFill(chainFill({}))).toMatchObject({
			token_id: "t1",
			condition_id: "0xabc",
			block_number: 1234,
			log_index: 3,
			time_s: Date.parse("2026-10-07T00:00:00.000Z") / 1000,
			wallclock: false,
		});
		expect(
			bookFillFromFill(chainFill({ block_number: 77 }))?.block_number,
		).toBe(77);
	});

	it("never turns a null, absent or malformed block into block 0", () => {
		for (const block_number of [
			null,
			undefined,
			"",
			"12ab",
			"-5",
			Number.NaN,
			1.5,
		]) {
			expect(bookFillFromFill(chainFill({ block_number }))).toBeNull();
		}
	});

	it("rejects a fill missing its asset, condition or log index", () => {
		expect(bookFillFromFill(chainFill({ asset: undefined }))).toBeNull();
		expect(bookFillFromFill(chainFill({ asset: "" }))).toBeNull();
		expect(bookFillFromFill(chainFill({ condition_id: undefined }))).toBeNull();
		expect(bookFillFromFill(chainFill({ log_index: undefined }))).toBeNull();
	});

	it("carries the wall-clock attribute", () => {
		expect(
			bookFillFromFill(chainFill({ observed_at_source: "wallclock" }))
				?.wallclock,
		).toBe(true);
		expect(
			bookFillFromFill(chainFill({ observed_at_source: "block" }))?.wallclock,
		).toBe(false);
	});
});

describe("target-fill-book fidelity: only changed tokens are compared", () => {
	function tokenRow(i: string, over: Partial<BookRow> = {}): BookRow {
		return row({ token_id: i, condition_id: `cond-${i}`, ...over });
	}

	it("does not let quiet tokens dilute the mismatch rate", () => {
		const book = createTargetFillBook();
		const quiet = Array.from({ length: 10 }, (_, i) => `q${i}`);
		const changed = ["c0", "c1", "c2", "c3"];
		book.adoptSnapshot({
			rows: [...quiet, ...changed].map((t) => tokenRow(t)),
			captured_ms: T0,
			now_ms: T0,
		});
		for (const t of changed) {
			book.applyFill(
				fill({
					token_id: t,
					condition_id: `cond-${t}`,
					time_s: 600,
					size_usdc: 5,
					price: 0.5,
				}),
				T0,
			);
		}
		const r = book.adoptSnapshot({
			rows: [
				...quiet.map((t) => tokenRow(t)), // identical to the held rows
				tokenRow("c0", { size_shares: 99, cost_usdc: 9, last_event_at_s: 600 }),
				tokenRow("c1", { size_shares: 99, cost_usdc: 9, last_event_at_s: 600 }),
				tokenRow("c2", {
					size_shares: 20,
					cost_usdc: 99,
					last_event_at_s: 600,
				}),
				tokenRow("c3", { size_shares: 20, cost_usdc: 9, last_event_at_s: 600 }),
			],
			captured_ms: T0 + 60_000,
			now_ms: T0 + 60_000,
		});
		// 3 of the 4 changed tokens mismatch; the 10 quiet tokens are skipped, not
		// counted as free matches.
		expect(r).toMatchObject({
			comparisons: 4,
			mismatches: 3,
			skipped_unchanged: 10,
		});
	});

	it("compares a token whose watermark advanced with no fills seen (a missed fill)", () => {
		const book = createTargetFillBook();
		book.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		const r = book.adoptSnapshot({
			rows: [row({ size_shares: 20, cost_usdc: 9, last_event_at_s: 700 })],
			captured_ms: T0 + 60_000,
			now_ms: T0 + 60_000,
		});
		expect(r).toMatchObject({ comparisons: 1, mismatches: 1 });
	});

	it("counts each skip reason", () => {
		// cold: first seen in a snapshot while the book already holds one
		const cold = createTargetFillBook();
		cold.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		expect(
			cold.adoptSnapshot({
				rows: [row(), tokenRow("new")],
				captured_ms: T0 + 60_000,
				now_ms: T0 + 60_000,
			}),
		).toMatchObject({ skipped_cold: 1, skipped_unchanged: 1 });

		// wall-clock fill inside the fold range
		const wall = createTargetFillBook();
		wall.adoptSnapshot({ rows: [row()], captured_ms: T0, now_ms: T0 });
		wall.applyFill(fill({ time_s: 1000, wallclock: true }), T0);
		expect(
			wall.adoptSnapshot({
				rows: [row({ last_event_at_s: 1010 })],
				captured_ms: T0 + 10_000,
				now_ms: T0 + 10_000,
			}),
		).toMatchObject({ skipped_wallclock: 1, comparisons: 0 });

		// truncated: retention dropped a fill the new row does not cover
		const trunc = createTargetFillBook();
		trunc.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: T0,
			now_ms: T0,
		});
		trunc.applyFill(fill({ time_s: 1000 }), T0);
		const later = T0 + BOOK_RETENTION_MS + 60_000;
		trunc.adoptSnapshot({
			rows: [row({ last_event_at_s: 500 })],
			captured_ms: later,
			now_ms: later,
		});
		expect(
			trunc.adoptSnapshot({
				rows: [row({ last_event_at_s: 600 })],
				captured_ms: later + 60_000,
				now_ms: later + 60_000,
			}),
		).toMatchObject({ skipped_truncated: 1, comparisons: 0 });
	});
});

describe("target-fill-book dominant-token check", () => {
	const A = "tok-a";
	const B = "tok-b";
	const base = (): ReturnType<typeof createTargetFillBook> => {
		const book = createTargetFillBook();
		book.adoptSnapshot({
			rows: [
				row({ token_id: A, cost_usdc: 10, size_shares: 20 }),
				row({ token_id: B, cost_usdc: 5, size_shares: 10 }),
			],
			captured_ms: T0,
			now_ms: T0,
		});
		// A BUY on B that makes B dominant (15 vs 10).
		book.applyFill(
			fill({ token_id: B, time_s: 600, size_usdc: 10, price: 0.5 }),
			T0,
		);
		return book;
	};

	it("counts no flip when folded and new snapshot agree on the dominant token", () => {
		const r = base().adoptSnapshot({
			rows: [
				row({ token_id: A, cost_usdc: 10, size_shares: 20 }),
				row({
					token_id: B,
					cost_usdc: 15,
					size_shares: 30,
					last_event_at_s: 600,
				}),
			],
			captured_ms: T0 + 60_000,
			now_ms: T0 + 60_000,
		});
		expect(r).toMatchObject({ dominant_checks: 1, dominant_flips: 0 });
	});

	it("counts a flip when the new snapshot makes another token dominant", () => {
		const r = base().adoptSnapshot({
			rows: [
				// A grew past B without any fill the book saw.
				row({
					token_id: A,
					cost_usdc: 20,
					size_shares: 40,
					last_event_at_s: 650,
				}),
				row({
					token_id: B,
					cost_usdc: 15,
					size_shares: 30,
					last_event_at_s: 600,
				}),
			],
			captured_ms: T0 + 60_000,
			now_ms: T0 + 60_000,
		});
		expect(r).toMatchObject({ dominant_checks: 1, dominant_flips: 1 });
	});

	it("does not check conditions where nothing changed or a token was not comparable", () => {
		const quiet = createTargetFillBook();
		const rows = [
			row({ token_id: A, cost_usdc: 10 }),
			row({ token_id: B, cost_usdc: 5 }),
		];
		quiet.adoptSnapshot({ rows, captured_ms: T0, now_ms: T0 });
		expect(
			quiet.adoptSnapshot({
				rows,
				captured_ms: T0 + 60_000,
				now_ms: T0 + 60_000,
			}),
		).toMatchObject({ dominant_checks: 0, dominant_flips: 0 });

		// One token has a null watermark: the condition is not comparable.
		expect(
			base().adoptSnapshot({
				rows: [
					row({ token_id: A, cost_usdc: 10, last_event_at_s: null }),
					row({
						token_id: B,
						cost_usdc: 15,
						size_shares: 30,
						last_event_at_s: 600,
					}),
				],
				captured_ms: T0 + 60_000,
				now_ms: T0 + 60_000,
			}),
		).toMatchObject({ dominant_checks: 0, dominant_flips: 0 });
	});
});

describe("target-fill-book batch apply", () => {
	it("applies a batch and bounds retention across all tokens once", () => {
		const book = createTargetFillBook();
		const t0 = 1_000_000;
		book.applyFills(
			[
				fill({ token_id: "a", time_s: 1000 }),
				fill({ token_id: "b", time_s: 1001 }),
			],
			t0,
		);
		expect(book.stats().retained_fills).toBe(2);
		const later = t0 + BOOK_RETENTION_MS + 60_000;
		book.applyFills(
			[fill({ token_id: "c", time_s: Math.floor(later / 1000) })],
			later,
		);
		expect(book.stats().retained_fills).toBe(1);
	});
});
