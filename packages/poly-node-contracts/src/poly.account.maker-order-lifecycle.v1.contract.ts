// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.maker-order-lifecycle.v1.contract`
 * Purpose: Wire contract for `poly.account.maker-order-lifecycle.v1` (task.1791071199 part B,
 *   hub atoms `paper-metric-set` (c) and `poly-algo-experiments`): one row per placed live
 *   order of one algorithm in one account, read from the saved order ledger. It is the order
 *   source of the replay behind `poly.twin-fidelity@1`; fills come from
 *   `poly.account.own-trades.v1`, never from this read.
 * Scope: Pure Zod metadata only. No DB, no env, no handler.
 * Invariants:
 *   - BOUNDED_READ: `since` is required, the window is at most 7 days and `limit` at most 200;
 *     rows are ordered by `(observed_at, order_id)` with an opaque cursor.
 *   - ORDER_ROWS_ONLY: a row exists only for a ledger row with an order id. Rows with no order
 *     id (pending or error before placement) are counted in `unplaced_row_count`, never listed.
 *   - UNKNOWN_IS_NULL: a key the ledger did not store is null, never a default. `size_shares`
 *     is `size_usdc / limit_price` and null unless both are stored and the price is positive.
 *   - DECISION_HASH_LABELLED: `decision_config_hash` is the decision's config hash, not the
 *     resolved entry config hash (bug.5187); the resolved hash comes from the entry journal.
 * Side-effects: none
 * Links: work/items/task.1791071199, https://poly.cognidao.org/knowledge/paper-metric-set
 * @public
 */

import { z } from "zod";

const IsoTimestampSchema = z.string().datetime({ offset: true });

export const POLY_MAKER_ORDER_LIFECYCLE_MAX_WINDOW_DAYS = 7;
export const POLY_MAKER_ORDER_LIFECYCLE_DEFAULT_LIMIT = 100;
export const POLY_MAKER_ORDER_LIFECYCLE_MAX_LIMIT = 200;

export const PolyAccountMakerOrderLifecycleQuerySchema = z
	.object({
		billing_account_id: z.string().uuid(),
		/** A dotted algorithm family id, e.g. `poly.market-maker.two-sided`. */
		algorithm_id: z
			.string()
			.max(80)
			.regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/, "dotted algorithm family id"),
		since: IsoTimestampSchema,
		/** Defaults to now (capped at `since` plus the maximum window). */
		until: IsoTimestampSchema.optional(),
		cursor: z.string().min(1).max(512).optional(),
		limit: z.coerce
			.number()
			.int()
			.min(1)
			.max(POLY_MAKER_ORDER_LIFECYCLE_MAX_LIMIT)
			.default(POLY_MAKER_ORDER_LIFECYCLE_DEFAULT_LIMIT),
	})
	.refine(
		(q) => q.until === undefined || Date.parse(q.since) < Date.parse(q.until),
		{ message: "`since` must be before `until`", path: ["since"] },
	)
	.refine(
		(q) =>
			q.until === undefined ||
			Date.parse(q.until) - Date.parse(q.since) <=
				POLY_MAKER_ORDER_LIFECYCLE_MAX_WINDOW_DAYS * 86_400_000,
		{ message: "window longer than 7 days", path: ["until"] },
	);
export type PolyAccountMakerOrderLifecycleQuery = z.infer<
	typeof PolyAccountMakerOrderLifecycleQuerySchema
>;

export const PolyMakerOrderLifecycleRowSchema = z.object({
	order_id: z.string(),
	client_order_id: z.string(),
	/** Canonical `0x` plus 64 hex digits, or null when the ledger id does not normalize. */
	condition_id: z.string().nullable(),
	/** The exact stored ledger market id. */
	market_id: z.string(),
	token_id: z.string().nullable(),
	side: z.enum(["BUY", "SELL"]).nullable(),
	limit_price: z.number().nullable(),
	size_shares: z.number().nullable(),
	/** The ledger row's realized shares (cumulative); null until a fill is observed. */
	ledger_filled_shares: z.number().nullable(),
	/** `limit` for a resting quote, `market_fok` for a take; null when not stored. */
	placement: z.string().nullable(),
	quote_level: z.number().int().nullable(),
	/** Canonical ledger status: pending | open | filled | partial | canceled | error. */
	status: z.string(),
	observed_at: z.string(),
	updated_at: z.string(),
	algorithm_id: z.string().nullable(),
	algorithm_version_id: z.string().nullable(),
	decision_config_hash: z.string().nullable(),
	/** Resolved entry config hash from `attributes.entry_config_hash` (bug.5351). */
	entry_config_hash: z.string().nullable().optional(),
	/** Per-algorithm planner digest (40-hex for market-maker, `sha256:<64-hex>` for rewards-maker). */
	planner_digest: z.string().nullable().optional(),
	/** Identity-verified cancel acknowledgement timestamp (`venue_cancel_ack`). */
	cancel_ack_at: z.string().nullable().optional(),
});
export type PolyMakerOrderLifecycleRow = z.infer<
	typeof PolyMakerOrderLifecycleRowSchema
>;

export const PolyAccountMakerOrderLifecycleResponseSchema = z.object({
	billing_account_id: z.string(),
	algorithm_id: z.string(),
	since: z.string(),
	until: z.string(),
	orders: z.array(PolyMakerOrderLifecycleRowSchema),
	next_cursor: z.string().nullable(),
	/** True when this response ends the window (no further page). */
	complete: z.boolean(),
	/** Ledger rows in the window with no order id (capped count). */
	unplaced_row_count: z.number().int().nonnegative(),
	unplaced_row_count_capped: z.boolean(),
});
export type PolyAccountMakerOrderLifecycleResponse = z.infer<
	typeof PolyAccountMakerOrderLifecycleResponseSchema
>;

export const polyAccountMakerOrderLifecycleOperation = {
	id: "poly.account.maker-order-lifecycle.v1",
	summary:
		"Placed live orders of one algorithm per order (window at most 7 days), from the saved ledger",
	input: PolyAccountMakerOrderLifecycleQuerySchema,
	output: PolyAccountMakerOrderLifecycleResponseSchema,
} as const;
