// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.own-trades.v1.contract`
 * Purpose: Wire contract for `poly.account.own-trades.v1` (task.1791071157, hub atom
 *   `poly-own-trades-read`): one account's own CLOB executions, one row per
 *   (venue trade, order), read from the saved `poly_order_trades` fact series.
 * Scope: Pure Zod metadata only. No DB, no env, no handler.
 * Invariants:
 *   - BOUNDED_READ: `since` is required, the window is at most 7 days and `limit` at
 *     most 200; rows are ordered by `(match_time, venue_trade_id)` with an opaque cursor.
 *   - UNKNOWN_IS_NULL: `fee_usdc` is null unless it reconciles to the ledger; never 0 by default.
 *   - COMPLETENESS_IS_EXPLICIT: `order_complete` per row and `unrecorded_order_count` for
 *     the window say when stored trades do not cover the ledger's shares.
 * Side-effects: none
 * Links: work/items/task.1791071157, https://poly.cognidao.org/knowledge/poly-own-trades-read
 * @public
 */

import { z } from "zod";

const IsoTimestampSchema = z.string().datetime({ offset: true });

export const POLY_OWN_TRADES_MAX_WINDOW_DAYS = 7;
export const POLY_OWN_TRADES_DEFAULT_LIMIT = 100;
export const POLY_OWN_TRADES_MAX_LIMIT = 200;

export const PolyAccountOwnTradesQuerySchema = z
	.object({
		billing_account_id: z.string().uuid(),
		since: IsoTimestampSchema,
		/** Defaults to now (capped at `since` plus the maximum window). */
		until: IsoTimestampSchema.optional(),
		condition_id: z.string().min(1).max(128).optional(),
		cursor: z.string().min(1).max(512).optional(),
		limit: z.coerce
			.number()
			.int()
			.min(1)
			.max(POLY_OWN_TRADES_MAX_LIMIT)
			.default(POLY_OWN_TRADES_DEFAULT_LIMIT),
	})
	.refine(
		(q) => q.until === undefined || Date.parse(q.since) < Date.parse(q.until),
		{ message: "`since` must be before `until`", path: ["since"] },
	)
	.refine(
		(q) =>
			q.until === undefined ||
			Date.parse(q.until) - Date.parse(q.since) <=
				POLY_OWN_TRADES_MAX_WINDOW_DAYS * 86_400_000,
		{ message: "window longer than 7 days", path: ["until"] },
	);
export type PolyAccountOwnTradesQuery = z.infer<
	typeof PolyAccountOwnTradesQuerySchema
>;

export const PolyOwnTradeRowSchema = z.object({
	venue_trade_id: z.string(),
	order_id: z.string(),
	condition_id: z.string().nullable(),
	token_id: z.string(),
	side: z.enum(["BUY", "SELL"]),
	price: z.number(),
	shares: z.number(),
	/** Our leg's rate in basis points; null when the venue did not send one. */
	fee_rate_bps: z.number().nullable(),
	/** Null unless reconciled to the ledger; 0 only for a proven post-only maker order. */
	fee_usdc: z.number().nullable(),
	venue_fill_role: z.enum(["maker", "taker"]),
	match_time: z.string(),
	tx_hash: z.string().nullable(),
	algorithm_id: z.string().nullable(),
	config_hash: z.string().nullable(),
	correlation_id: z.string().nullable(),
	/** True when the stored shares of this order equal the ledger `shares`. */
	order_complete: z.boolean(),
});
export type PolyOwnTradeRow = z.infer<typeof PolyOwnTradeRowSchema>;

export const PolyAccountOwnTradesResponseSchema = z.object({
	billing_account_id: z.string(),
	since: z.string(),
	until: z.string(),
	trades: z.array(PolyOwnTradeRowSchema),
	next_cursor: z.string().nullable(),
	/** True when this response ends the window and every order in it is covered. */
	complete: z.boolean(),
	/** Orders in the window with ledger shares above zero and no stored trades (capped count). */
	unrecorded_order_count: z.number().int().nonnegative(),
	unrecorded_order_count_capped: z.boolean(),
});
export type PolyAccountOwnTradesResponse = z.infer<
	typeof PolyAccountOwnTradesResponseSchema
>;

export const polyAccountOwnTradesOperation = {
	id: "poly.account.own-trades.v1",
	summary:
		"Own CLOB executions of one account over a bounded window (at most 7 days): venue trade id, order, token, side, price, size, fee, match time and algorithm lineage, with per-row order completeness and the count of unrecorded orders",
	input: PolyAccountOwnTradesQuerySchema,
	output: PolyAccountOwnTradesResponseSchema,
} as const;
