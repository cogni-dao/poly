// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@cogni/poly-node-contracts/poly.account.market-deltas.v1.contract`
 * Purpose: Human/agent contract for the saved market-delta rows of one account: the
 *   finished markets of its copy pairs (keyset-paged) and SQL aggregates over every row of
 *   the interval (story.5031, design atom `market-delta-contract` section 3).
 * Scope: Pure schemas and one operation literal. No authorization, DB, or IO.
 * Invariants:
 *   - SAVED_ROWS_ONLY: rows are what the hourly writer saved. No surface calls a data API.
 *   - ABS_GAP_IS_THE_MEASURE: `abs_gap_pct` is the measure. `signed_gap_pct` is kept only
 *     for diagnosis; no sort, filter or colour keys off its sign.
 *   - PERCENT_UNITS: every return, gap, share and rate is in percent (4.5 means 4.5%).
 *   - ELIGIBLE_DENOMINATOR: the KPI share divides by eligible markets; the share of
 *     comparable markets is a diagnostic beside the follow rate.
 *   - UNKNOWN_IS_NULL: a median or mean below `MIN_COMPARABLE_MARKETS` comparable markets,
 *     a stale run and a market we did not enter are null or typed, never 0.
 *   - BOUNDED_CURSOR_PAGES: rows are keyset-paged, never exhaustively hydrated.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-delta-contract, work/items/task.1791071020
 * @public
 */

import { z } from "zod";

import { PolyWalletOverviewIntervalSchema } from "./poly.wallet.overview.v1.contract";

const IsoTimestampSchema = z.string().datetime({ offset: true });
const PolyAddressSchema = z
	.string()
	.regex(/^0x[a-fA-F0-9]{40}$/)
	.transform((value) => value.toLowerCase());

export const POLY_MARKET_DELTAS_DEFAULT_LIMIT = 25;
export const POLY_MARKET_DELTAS_MAX_LIMIT = 100;
/** |gap| at or below this many percent counts as faithful (the KPI threshold). */
export const POLY_MARKET_DELTAS_THRESHOLD_PCT = 10;
/** Below this many comparable markets the median and mean |gap| are unavailable. */
export const POLY_MARKET_DELTAS_MIN_COMPARABLE = 20;
/** A newest complete run older than this makes the rows stale (design atom section 3). */
export const POLY_MARKET_DELTAS_MAX_RUN_AGE_SECONDS = 90 * 60;
/**
 * Days of CLOSED history the hourly walk reads (REDEEMABLE reads 30). A window older than this
 * has no CLOSED legs from before the writer ran, so readers show this note and no more.
 */
export const POLY_MARKET_DELTAS_CLOSED_COVERAGE_DAYS = 9;
/** The one calculator version this capability reads. */
export const POLY_MARKET_DELTAS_CALCULATOR_VERSION = 2;
/**
 * Upper bin edges of the |gap| histogram in percent: `<1`, `1-5`, `5-10`, `10-25`, `25-50`,
 * `50-100`, `100+`. The SQL `width_bucket` and the dashboard share these edges.
 */
export const POLY_MARKET_DELTAS_HISTOGRAM_EDGES_PCT = [
	1, 5, 10, 25, 50, 100,
] as const;

export const PolyMarketDeltasSortSchema = z.enum(["abs_gap", "finished_at"]);
export type PolyMarketDeltasSort = z.infer<typeof PolyMarketDeltasSortSchema>;

export const PolyAccountMarketDeltasQuerySchema = z.object({
	billing_account_id: z.string().uuid(),
	/** Window ending now. Ignored when `window_start` or `window_end` is given. */
	interval: PolyWalletOverviewIntervalSchema.default("1W"),
	/** Explicit half-open window `[window_start, window_end)`, used by metric readings. */
	window_start: IsoTimestampSchema.optional(),
	window_end: IsoTimestampSchema.optional(),
	/** One copy target; absent means every target with rows (a paused target keeps its history). */
	target_wallet: PolyAddressSchema.optional(),
	/** |gap| at or below this many percent counts as faithful in the two within-threshold shares. */
	threshold_pct: z.coerce
		.number()
		.min(0.1)
		.max(100)
		.default(POLY_MARKET_DELTAS_THRESHOLD_PCT),
	/** `abs_gap`: largest miss first, markets we did not enter last. `finished_at`: newest first. */
	sort: PolyMarketDeltasSortSchema.default("finished_at"),
	cursor: z.string().min(1).max(1024).optional(),
	/** 0 reads the aggregate only. */
	limit: z.coerce
		.number()
		.int()
		.min(0)
		.max(POLY_MARKET_DELTAS_MAX_LIMIT)
		.default(POLY_MARKET_DELTAS_DEFAULT_LIMIT),
	/** Pages after the first need not recompute the aggregate. */
	include_aggregate: z
		.enum(["true", "false"])
		.default("true")
		.transform((value) => value === "true"),
});
export type PolyAccountMarketDeltasQuery = z.infer<
	typeof PolyAccountMarketDeltasQuerySchema
>;

/** Owner-session alias: authorization resolves the account from the principal. */
export const PolyAccountMarketDeltasOwnerQuerySchema =
	PolyAccountMarketDeltasQuerySchema.omit({ billing_account_id: true });

export const PolyMarketDeltaSideSchema = z.object({
	legs: z.number().int().nonnegative(),
	cost_usdc: z.number().nonnegative(),
	pnl_usdc: z.number(),
	/** Percent; null when the side has no cost. */
	return_pct: z.number().nullable(),
	fees_usdc: z.number().nonnegative(),
});

export const PolyMarketDeltaLegSchema = z.object({
	side: z.enum(["ours", "target"]),
	condition_id: z.string().min(1),
	token_id: z.string().min(1),
	status: z.enum(["CLOSED", "REDEEMABLE"]),
	outcome: z.string().nullable(),
	/** Gamma payout per share, 0..1; null until resolved. */
	settle_price: z.number().min(0).max(1).nullable(),
});

export const PolyMarketDeltaRowSchema = z.object({
	/** `event_slug`, else the lowercased condition id. */
	market: z.string().min(1),
	title: z.string().nullable(),
	our_wallet: PolyAddressSchema,
	target_wallet: PolyAddressSchema,
	finished_at: IsoTimestampSchema,
	/** Our cost is above 0. A market we did not enter has no gap. */
	entered: z.boolean(),
	/** The measure: |target return - our return|, percent. Null when not entered. */
	abs_gap_pct: z.number().nonnegative().nullable(),
	/** Diagnosis only; never a sort, filter or colour key. Null when not entered. */
	signed_gap_pct: z.number().nullable(),
	ours: PolyMarketDeltaSideSchema,
	target: PolyMarketDeltaSideSchema,
	legs: z.array(PolyMarketDeltaLegSchema),
});
export type PolyMarketDeltaRow = z.infer<typeof PolyMarketDeltaRowSchema>;

export const PolyMarketDeltaHistogramBinSchema = z.object({
	label: z.string(),
	/** Inclusive lower edge, percent. */
	lo_pct: z.number().nonnegative(),
	/** Exclusive upper edge, percent; null on the open last bin. */
	hi_pct: z.number().positive().nullable(),
	count: z.number().int().nonnegative(),
});

/** SQL aggregates over EVERY row of the interval, never a page. */
export const PolyMarketDeltasAggregateSchema = z.object({
	/** Target markets that finished in the window. */
	eligible_markets: z.number().int().nonnegative(),
	/** Eligible markets where our cost is above 0. */
	comparable_markets: z.number().int().nonnegative(),
	/** 100 x comparable / eligible; null with no eligible market. */
	follow_rate_pct: z.number().nullable(),
	threshold_pct: z.number().positive(),
	/** KPI: 100 x (comparable with |gap| <= threshold) / eligible; null with no eligible market. */
	within_threshold_share_pct: z.number().nullable(),
	/** Diagnostic only: the same count over comparable markets. */
	within_threshold_share_of_comparable_pct: z.number().nullable(),
	/** Over comparable markets; null below `min_comparable`. */
	median_abs_gap_pct: z.number().nullable(),
	mean_abs_gap_pct: z.number().nullable(),
	min_comparable: z.number().int().positive(),
	/** Comparable markets binned by |gap|. */
	histogram: z.array(PolyMarketDeltaHistogramBinSchema),
	/** Σ our fees over the finished rows of the window, USDC. */
	our_fees_usdc: z.number().nonnegative(),
	/** Σ our cost over the same rows, USDC. */
	our_cost_usdc: z.number().nonnegative(),
	/** 100 x fees / cost over the same rows; null at zero cost. */
	fee_share_pct: z.number().nullable(),
});
export type PolyMarketDeltasAggregate = z.infer<
	typeof PolyMarketDeltasAggregateSchema
>;

export const PolyMarketDeltaRunSchema = z.object({
	wallet_address: PolyAddressSchema,
	role: z.enum(["ours", "target"]),
	run_id: z.string().uuid(),
	ended_at: IsoTimestampSchema,
});

/**
 * The newest run of a wallet in ANY state: a run that is still `running`, ended incomplete
 * (`reason`: `page_cap`, `rate_limited`, `gamma_partial:<n>`, `tick_error`, `abandoned`, ...) or
 * completed. It makes a stuck or failing writer visible through the capability, without logs.
 */
export const PolyMarketDeltaAttemptSchema = z.object({
	wallet_address: PolyAddressSchema,
	role: z.enum(["ours", "target"]),
	run_id: z.string().uuid(),
	started_at: IsoTimestampSchema,
	/** Null while the run is open. */
	ended_at: IsoTimestampSchema.nullable(),
	complete: z.boolean(),
	reason: z.string().nullable(),
});

export const PolyMarketDeltasFreshnessSchema = z.object({
	calculator_version: z.literal(POLY_MARKET_DELTAS_CALCULATOR_VERSION),
	/** `never_run`: some wallet has no complete run; `stale`: the oldest complete run is too old. */
	status: z.enum(["fresh", "stale", "never_run"]),
	max_age_seconds: z.literal(POLY_MARKET_DELTAS_MAX_RUN_AGE_SECONDS),
	/** Age of the OLDEST newest-complete run across the wallets in scope; null when never run. */
	age_seconds: z.number().nonnegative().nullable(),
	runs: z.array(PolyMarketDeltaRunSchema),
	/**
	 * The newest run of each wallet in scope in any state (see `PolyMarketDeltaAttemptSchema`).
	 * With no saved rows the wallets are the account's own active pair wallets, so a writer that
	 * never completed a walk still shows why.
	 */
	attempts: z.array(PolyMarketDeltaAttemptSchema).optional(),
});

export const PolyAccountMarketDeltasResponseSchema = z.object({
	billing_account_id: z.string().uuid(),
	captured_at: IsoTimestampSchema,
	window: z.object({
		start: IsoTimestampSchema.nullable(),
		end: IsoTimestampSchema,
	}),
	target_wallet: PolyAddressSchema.nullable(),
	sort: PolyMarketDeltasSortSchema,
	limit: z.number().int().nonnegative(),
	markets: z.array(PolyMarketDeltaRowSchema),
	next_cursor: z.string().nullable(),
	/** Null when the caller sent `include_aggregate=false`. */
	aggregate: PolyMarketDeltasAggregateSchema.nullable(),
	freshness: PolyMarketDeltasFreshnessSchema,
	/** The CLOSED history the rows cover, in days. A window older than this is partly uncovered. */
	closed_coverage_days: z.literal(POLY_MARKET_DELTAS_CLOSED_COVERAGE_DAYS),
	sources: z.object({
		rows: z.literal("poly_market_delta_rows"),
		legs: z.literal("poly_public_position_legs"),
		runs: z.literal("poly_market_delta_runs"),
	}),
});
export type PolyAccountMarketDeltasResponse = z.infer<
	typeof PolyAccountMarketDeltasResponseSchema
>;

export const polyAccountMarketDeltasOperation = {
	id: "poly.account.market-deltas.v1",
	summary:
		"Saved market-delta rows of this account: finished markets with |gap|, per-side cost, P&L, fees and return, plus SQL aggregates (histogram, median, within-threshold shares, follow rate, fee share) over the interval",
	input: PolyAccountMarketDeltasQuerySchema,
	output: PolyAccountMarketDeltasResponseSchema,
} as const;
