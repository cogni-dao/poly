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
 *   - SETTLEMENT_ONCE: per token, net shares × payout + sell proceeds − buy cost. Redeems
 *     are not read, so a settlement counts once.
 *   - PAYOUT: the recorded payout (redeem's chain payout), else 1 for `winner` and 0 for
 *     `loser`; more than one winner without a recorded payout is a conflict.
 *   - FEE_BASIS_PER_FILL: a live fill stamped `post_only = true` OR proven 100% maker
 *     by authenticated CLOB trade receipts (`fee_provenance_source = 'clob_associated_trades'`
 *     and `venue_fill_role = 'maker'`, without contradiction) is a maker fill (fee =
 *     recorded or 0); any other fill needs a recorded fee above 0; anything else is
 *     unknown. Paper post-only rows prove nothing: the sidecar can fill as taker.
 *   - UNKNOWN_IS_NULL: an unknown fee, fill size or a net-short token makes
 *     `net_pnl_usdc` null, never 0. Unrealized marks are not computed.
 *   - SUM_OF_ROWS (bug.5195): `markets` rows carry the settled cohort per market with the
 *     same terms; the aggregate's money fields are the sums of those rows, computed in the
 *     same statement. BOUNDED: `condition_ids` (<= 224) filters; rows cap at 224 (the same cap as condition_ids),
 *     newest `resolved_at` first, with `markets_truncated`; each row holds at most 4 tokens. Both are additive.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/independent-paper-pnl-design, work/items/task.1791071044,
 *   work/items/bug.5195, https://poly.cognidao.org/knowledge/net-pnl-market-rows
 * @public
 */

import { z } from "zod";

const IsoTimestampSchema = z.string().datetime({ offset: true });

/** Days of fills read before the window start; older entries are outside the read. */
export const POLY_ALGORITHM_NET_PNL_LOOKBACK_DAYS = 30;
/** Longest window the capability accepts, in days. */
export const POLY_ALGORITHM_NET_PNL_MAX_WINDOW_DAYS = 30;

/** Most condition ids one read may filter on. */
export const POLY_ALGORITHM_NET_PNL_MAX_CONDITION_IDS = 224;
/** Most per-market rows one response carries. */
export const POLY_ALGORITHM_NET_PNL_MAX_MARKET_ROWS = 224;

/** A dotted algorithm family id, e.g. `poly.market-maker.two-sided`. */
export const PolyAlgorithmFamilyIdSchema = z
	.string()
	.max(80)
	.regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/, "dotted algorithm family id");

export const PolyAccountAlgorithmNetPnlQuerySchema = z
	.object({
		billing_account_id: z.string().uuid(),
		algorithm_id: PolyAlgorithmFamilyIdSchema,
		mode: z.enum(["live", "paper"]).optional(),
		window_start: IsoTimestampSchema,
		window_end: IsoTimestampSchema,
		/** Optional filter: only these markets (lowercase 0x ids) are read. */
		condition_ids: z
			.array(z.string().regex(/^0x[0-9a-f]+$/, "lowercase 0x condition id"))
			.max(POLY_ALGORITHM_NET_PNL_MAX_CONDITION_IDS)
			.optional(),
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
	/** Live maker fills proven by placement `post_only` or CLOB trade maker provenance. */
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
});
export type PolyAlgorithmNetPnlSettled = z.infer<
	typeof PolyAlgorithmNetPnlSettledSchema
>;

/** One held token of a settled market; null `net_pnl_usdc` when the market is unknown. */
export const PolyAlgorithmNetPnlTokenRowSchema = z.object({
	token_id: z.string(),
	buy_shares: usd,
	buy_cost_usdc: usd,
	sell_shares: usd,
	sell_proceeds_usdc: usd,
	payout: usd.nullable(),
	settlement_usdc: usd,
	fees_usdc: usd,
	net_pnl_usdc: usd.nullable(),
});
export type PolyAlgorithmNetPnlTokenRow = z.infer<
	typeof PolyAlgorithmNetPnlTokenRowSchema
>;

/** One settled market of the cohort; null `net_pnl_usdc` carries its `unknown_reason`. */
export const PolyAlgorithmNetPnlMarketRowSchema = z.object({
	condition_id: z.string(),
	resolved_at: IsoTimestampSchema,
	fills: count,
	buy_cost_usdc: usd,
	sell_proceeds_usdc: usd,
	settlement_usdc: usd,
	fees_usdc: usd,
	net_pnl_usdc: usd.nullable(),
	/** Per-token terms; the market row sums them (closed legs read these). */
	tokens: z.array(PolyAlgorithmNetPnlTokenRowSchema).max(4),
	unknown_reason: z
		.enum([
			"fee_unknown",
			"fill_size_unknown",
			"net_short",
			"outcome_conflict",
			"lookback_truncated",
		])
		.nullable(),
});
export type PolyAlgorithmNetPnlMarketRow = z.infer<
	typeof PolyAlgorithmNetPnlMarketRowSchema
>;

export const PolyAccountAlgorithmNetPnlResponseSchema = z.object({
	billing_account_id: z.string().uuid(),
	algorithm_id: PolyAlgorithmFamilyIdSchema,
	/** Explicit ledger mode applied to every scoped read, if requested. */
	mode: z.enum(["live", "paper"]).optional(),
	window_start: IsoTimestampSchema,
	window_end: IsoTimestampSchema,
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
	/** Settled markets, newest `resolved_at` first, at most 224; `settled` sums them. */
	markets: z
		.array(PolyAlgorithmNetPnlMarketRowSchema)
		.max(POLY_ALGORITHM_NET_PNL_MAX_MARKET_ROWS)
		.optional(),
	markets_truncated: z.boolean().optional(),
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
});
export type PolyAccountAlgorithmNetPnlResponse = z.infer<
	typeof PolyAccountAlgorithmNetPnlResponseSchema
>;

export const polyAccountAlgorithmNetPnlOperation = {
	id: "poly.account.algorithm-net-pnl.v1",
	summary:
		"Net P&L after fees of one algorithm in this account over a window: settled markets from the order ledger and saved payouts, fee basis per fill, open markets and taker-order counts",
	input: PolyAccountAlgorithmNetPnlQuerySchema,
	output: PolyAccountAlgorithmNetPnlResponseSchema,
} as const;
