// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.algorithm-net-pnl.v1.contract`
 * Purpose: Contract for the net P&L after fees of ONE algorithm in ONE account over a
 *   half-open window, read from the order ledger and saved payouts (task.1791071044,
 *   design atom `independent-paper-pnl-design`). The KPI calculator
 *   `poly.algorithm-net-pnl@1` is a client of this capability.
 * Scope: Pure schemas and one operation literal. No authorization, DB, or IO.
 * Invariants:
 *   - SETTLED_COHORT: a market counts when every token the algorithm holds in it has a
 *     terminal outcome row (winner or loser, payout and resolved_at set) and its latest
 *     resolved_at lies in `[window_start, window_end)`.
 *     With `last_markets` = N the window is a search window of at most 3 days and only its
 *     N most recent such markets count (latest resolved_at descending, then condition id).
 *   - SETTLEMENT_ONCE: per token, net shares × payout + sell proceeds − buy cost. Redeems
 *     are not read, so a settlement counts once.
 *   - PAYOUT: the recorded payout (redeem's chain payout), else 1 for `winner` and 0 for
 *     `loser`; more than one winner without a recorded payout is a conflict.
 *   - FEE_BASIS_PER_FILL: a live fill stamped `post_only = true` OR proven 100% maker
 *     by authenticated CLOB trade receipts (`fee_provenance_source = 'clob_associated_trades'`
 *     and `venue_fill_role = 'maker'`, without contradiction) is a maker fill (fee =
 *     recorded or 0); any other fill needs a recorded fee above 0; anything else is
 *     unknown. A paper fill stamped `post_only = true` with a recorded fee (0 or more) is also a
 *     maker fill (bug.5237): the hosted engine rejects a post-only order that would cross. A paper
 *     fill with no fee, or with fee 0 and no stamp, is unknown. Paper maker rebates count as 0
 *     until bug.5232.
 *   - UNKNOWN_IS_NULL: an unknown fee, fill size or a net-short token makes
 *     `net_pnl_usdc` null, never 0. Unrealized marks are not computed.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/independent-paper-pnl-design, work/items/task.1791071044
 * @public
 */

import { z } from "zod";

const IsoTimestampSchema = z.string().datetime({ offset: true });

/** Days of fills read before the window start; older entries are outside the read. */
export const POLY_ALGORITHM_NET_PNL_LOOKBACK_DAYS = 30;
/** Longest window the capability accepts, in days. */
export const POLY_ALGORITHM_NET_PNL_MAX_WINDOW_DAYS = 30;

/** Longest search window with `last_markets`, in days. */
export const POLY_ALGORITHM_NET_PNL_LAST_MARKETS_WINDOW_DAYS = 3;

/** Sentinel `algorithm_id` selecting all non-null algorithm families in one account. */
export const POLY_ALL_ALGORITHMS_ID = "all" as const;

/** A dotted algorithm family id, e.g. `poly.market-maker.two-sided`. */
export const PolyAlgorithmFamilyIdSchema = z
	.string()
	.max(80)
	.regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/, "dotted algorithm family id");

/** Target selector for algorithm net P&L: one family id, or `"all"` with explicit `mode`. */
export const PolyAlgorithmNetPnlTargetIdSchema = z.union([
	PolyAlgorithmFamilyIdSchema,
	z.literal(POLY_ALL_ALGORITHMS_ID),
]);
export type PolyAlgorithmNetPnlTargetId = z.infer<
	typeof PolyAlgorithmNetPnlTargetIdSchema
>;

export const PolyAccountAlgorithmNetPnlQuerySchema = z
	.object({
		billing_account_id: z.string().uuid(),
		algorithm_id: PolyAlgorithmNetPnlTargetIdSchema,
		mode: z.enum(["live", "paper"]).optional(),
		window_start: IsoTimestampSchema,
		window_end: IsoTimestampSchema,
		/**
		 * `"true"` also returns one row per settled condition (task.1791071198). A GET query
		 * string cannot carry a boolean, so the wire form is the string. Requires `mode`.
		 */
		per_condition: z.enum(["true", "false"]).optional(),
		/**
		 * Count only the N most recent settled markets (by `resolved_at` desc, then condition
		 * id) inside the window; the window is then a search window of at most 3 days.
		 */
		last_markets: z.coerce.number().int().min(5).max(100).optional(),
	})
	.refine(
		(q) => q.algorithm_id !== POLY_ALL_ALGORITHMS_ID || q.mode !== undefined,
		{
			message: '`algorithm_id="all"` requires explicit `mode`',
			path: ["mode"],
		},
	)
	.refine(
		(q) =>
			q.algorithm_id !== POLY_ALL_ALGORITHMS_ID || q.per_condition !== "true",
		{
			message: '`per_condition` is not available with `algorithm_id="all"`',
			path: ["per_condition"],
		},
	)
	.refine(
		(q) =>
			q.algorithm_id !== POLY_ALL_ALGORITHMS_ID || q.last_markets === undefined,
		{
			message: '`last_markets` is not available with `algorithm_id="all"`',
			path: ["last_markets"],
		},
	)
	.refine((q) => q.per_condition !== "true" || q.mode !== undefined, {
		message: "`per_condition` requires `mode`",
		path: ["per_condition"],
	})
	// `per_condition` needs `mode` and `last_markets` forbids it, so the pair can never be valid;
	// this names the pair in one message instead of leaving two unrelated ones.
	.refine((q) => q.per_condition !== "true" || q.last_markets === undefined, {
		message: "`per_condition` is not available with `last_markets`",
		path: ["per_condition"],
	})
	.refine((q) => Date.parse(q.window_start) < Date.parse(q.window_end), {
		message: "`window_start` must be before `window_end`",
		path: ["window_start"],
	})
	.refine(
		(q) =>
			Date.parse(q.window_end) - Date.parse(q.window_start) <=
			POLY_ALGORITHM_NET_PNL_MAX_WINDOW_DAYS * 86_400_000,
		{ message: "window longer than 30 days", path: ["window_end"] },
	)
	.refine((q) => q.last_markets === undefined || q.mode === undefined, {
		message: "`last_markets` is not available with `mode`",
		path: ["last_markets"],
	})
	.refine(
		(q) =>
			q.last_markets === undefined ||
			Date.parse(q.window_end) - Date.parse(q.window_start) <=
				POLY_ALGORITHM_NET_PNL_LAST_MARKETS_WINDOW_DAYS * 86_400_000,
		{
			message: "`last_markets` needs a window of at most 3 days",
			path: ["window_end"],
		},
	);
export type PolyAccountAlgorithmNetPnlQuery = z.infer<
	typeof PolyAccountAlgorithmNetPnlQuerySchema
>;

const usd = z.number();
const count = z.number().int().nonnegative();

/** Settled fields are partial diagnostics when lookback_complete is false. */
export const PolyAlgorithmNetPnlSettledSchema = z.object({
	/** Markets in the settled cohort. */
	markets: count,
	/** Filled order rows (realized shares) on those markets; one row can hold several trades. */
	fills: count,
	buy_cost_usdc: usd,
	sell_proceeds_usdc: usd,
	/** Σ net shares × payout. */
	settlement_usdc: usd,
	/** Σ fees of fills with a known fee basis. */
	fees_usdc: usd,
	/** settlement + sell proceeds − buy cost − fees; null when any unknown count is above 0 or no market counts. */
	net_pnl_usdc: usd.nullable(),
	/** Maker fills proven by placement `post_only`, CLOB trade maker provenance, or (paper) a stamped post-only fill with a recorded fee. */
	maker_fills: count,
	recorded_fee_fills: count,
	unknown_fee_fills: count,
	/** Fill rows with no realized shares, price, side or token. */
	fill_size_unknown: count,
	/** Tokens sold below zero net shares by this algorithm. */
	net_short_tokens: count,
	/** Settled markets with more than one winner row and no recorded payout. */
	outcome_conflicts: count,
	/** Settled markets with a fill of this algorithm older than `lookback_start`. */
	lookback_truncated: count,
	/** False when old history may affect the resolution cohort. */
	lookback_complete: z.boolean(),
	/** Oldest `resolved_at` of the counted markets; present only with `last_markets`. */
	oldest_resolved_at: IsoTimestampSchema.nullable().optional(),
});
export type PolyAlgorithmNetPnlSettled = z.infer<
	typeof PolyAlgorithmNetPnlSettledSchema
>;

/** A Verdict Input the row cannot supply yet, with the reason and no value. */
export const PolyAlgorithmNetPnlUnavailableInputSchema = z.object({
	field: z.string(),
	reason: z.string(),
	/** The work item that owns supplying the input. */
	owner: z.string(),
});

/** One decision count: outcome, reason and how many decisions carry that pair. */
export const PolyAlgorithmNetPnlDecisionCountSchema = z.object({
	outcome: z.string(),
	reason: z.string().nullable(),
	count: count,
});

/**
 * One condition of a paired paper comparison (task.1791071198). `settled` rows come from the
 * same statement as the aggregate, so for every counted field their sum equals `settled.*`.
 * `no_fill` rows are conditions with orders and no fill whose outcome settled in the window
 * (net 0 when complete). `unresolved` rows are conditions whose fills carry no token and so can
 * never settle. A row that is not `complete` has a null net; consumers drop it.
 */
export const PolyAlgorithmNetPnlConditionSchema = z.object({
	condition_id: z.string(),
	kind: z.enum(["settled", "no_fill", "unresolved"]),
	/** Row flags AND the read's global `lookback_complete` and single-mode flags. */
	complete: z.boolean(),
	/** Latest `resolved_at` of the condition's outcome rows. */
	settled_at: IsoTimestampSchema.nullable(),
	fills: count,
	/** Distinct order ids observed in the window. */
	placed_orders: count,
	buy_cost_usdc: usd,
	sell_proceeds_usdc: usd,
	settlement_usdc: usd,
	fees_usdc: usd,
	net_pnl_usdc: usd.nullable(),
	maker_fills: count,
	recorded_fee_fills: count,
	unknown_fee_fills: count,
	fill_size_unknown: count,
	net_short_tokens: count,
	outcome_conflict: z.boolean(),
	lookback_truncated: z.boolean(),
	/** Distinct algorithm version ids of the condition's ledger rows, sorted. */
	algorithm_version_ids: z.array(z.string()),
	/** Distinct DECISION config hashes, sorted. Not the resolved entry hash (bug.5187). */
	decision_config_hashes: z.array(z.string()),
	/** Exact market id strings stored on the condition's ledger rows. */
	market_ids: z.array(z.string()),
	event_key: z.string().nullable(),
	/** Decisions by (outcome, reason) over the read window; null with a reason when not read. */
	decisions: z.array(PolyAlgorithmNetPnlDecisionCountSchema).nullable(),
	decisions_unavailable: z.string().nullable(),
	/** Verdict Inputs this read cannot supply, each with its reason. */
	unavailable: z.array(PolyAlgorithmNetPnlUnavailableInputSchema),
});
export type PolyAlgorithmNetPnlCondition = z.infer<
	typeof PolyAlgorithmNetPnlConditionSchema
>;

/** Per-family breakdown row emitted when `algorithm_id === "all"` (task.1791071429). */
export const PolyAlgorithmNetPnlFamilyBreakdownSchema = z.object({
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	markets: count,
	fills: count,
	buy_cost_usdc: usd,
	sell_proceeds_usdc: usd,
	settlement_usdc: usd,
	fees_usdc: usd,
	net_pnl_usdc: usd.nullable(),
	maker_fills: count,
	recorded_fee_fills: count,
	unknown_fee_fills: count,
	fill_size_unknown: count,
	net_short_tokens: count,
	outcome_conflicts: count,
	lookback_truncated: count,
	open_markets: count,
	open_cost_usdc: usd,
});
export type PolyAlgorithmNetPnlFamilyBreakdown = z.infer<
	typeof PolyAlgorithmNetPnlFamilyBreakdownSchema
>;

export const PolyAccountAlgorithmNetPnlResponseSchema = z
	.object({
		billing_account_id: z.string().uuid(),
		algorithm_id: PolyAlgorithmNetPnlTargetIdSchema,
		/** Explicit ledger mode applied to every scoped read, if requested. */
		mode: z.enum(["live", "paper"]).optional(),
		window_start: IsoTimestampSchema,
		window_end: IsoTimestampSchema,
		/** Echo of the request's `last_markets`; absent when it was not requested. */
		last_markets: z.number().int().optional(),
		/** Fills observed before this time are not read. */
		lookback_start: IsoTimestampSchema,
		/** Database time of the read snapshot. */
		read_at: IsoTimestampSchema,
		/** Newest `updated_at` of the outcome rows read; null when none was read. */
		outcomes_as_of: IsoTimestampSchema.nullable(),
		/** Distinct ledger modes of the rows read (`live`, `paper`). */
		modes: z.array(z.string()),
		lineage: z
			.object({
				complete: z.boolean(),
				assignment_ids: z.array(z.string()).max(200),
				algorithm_version_id: z.string().nullable(),
				config_hash: z.string().nullable(),
				/**
				 * Resolved entry config hash stamped on ledger rows (task.1791071163):
				 * the one hash among stamped rows; null when none or more than one.
				 * Unlike `config_hash` it does not move with the guard's slot cap.
				 */
				entry_config_hash: z.string().nullable().optional(),
				/** Distinct entry hashes among stamped rows. */
				entry_config_hashes: z.number().int().nonnegative().optional(),
				/** Fill-side rows (30-day lookback, NULL `order_id` included) with no stamp. */
				entry_config_unstamped_fills: z.number().int().nonnegative().optional(),
				/** Window order rows with no stamp. */
				entry_config_unstamped_orders: z
					.number()
					.int()
					.nonnegative()
					.optional(),
			})
			.optional(),
		activity: z
			.object({
				complete: z.boolean(),
				as_of_complete: z.boolean(),
				open_cost_complete: z.boolean(),
				execution_window_complete: z.boolean(),
				open_positions: count,
				open_positions_complete: z.boolean(),
				placed_orders: count,
				filled_orders: count,
				filled_markets: count,
				sizes_complete: z.boolean(),
				min_size_usdc: usd.nullable(),
				max_size_usdc: usd.nullable(),
			})
			.optional(),
		settled: PolyAlgorithmNetPnlSettledSchema,
		/** In-lookback markets with no complete terminal outcome; not a full inventory. */
		open: z.object({ markets: count, cost_usdc: usd }),
		/** Orders placed (`order_id` set) and observed in the window. */
		orders: z.object({
			placed: count,
			/** Stamped `post_only = false`: the order could take liquidity. */
			taker: count,
			/** No post-only stamp: placement unproven. */
			unproven: count,
		}),
		spine: z.literal("poly_copy_trade_fills"),
		/** Present only when the query asked for `per_condition=true`. */
		conditions: z.array(PolyAlgorithmNetPnlConditionSchema).optional(),
		/** Present only when `algorithm_id === "all"`, sorted by `algorithm_id` ascending. */
		by_family: z.array(PolyAlgorithmNetPnlFamilyBreakdownSchema).optional(),
	})
	.refine(
		(r) =>
			(r.algorithm_id === POLY_ALL_ALGORITHMS_ID) ===
			(r.by_family !== undefined),
		{
			message:
				'`by_family` must be present if and only if `algorithm_id="all"`',
			path: ["by_family"],
		},
	);
export type PolyAccountAlgorithmNetPnlResponse = z.infer<
	typeof PolyAccountAlgorithmNetPnlResponseSchema
>;

export const polyAccountAlgorithmNetPnlOperation = {
	id: "poly.account.algorithm-net-pnl.v1",
	summary:
		'Net P&L after fees of one algorithm (or all families via `algorithm_id="all"` with explicit `mode`) in this account over a window: settled markets from the order ledger and saved payouts, fee basis per fill, open markets, taker-order counts, and optional `by_family` breakdown',
	input: PolyAccountAlgorithmNetPnlQuerySchema,
	output: PolyAccountAlgorithmNetPnlResponseSchema,
} as const;
