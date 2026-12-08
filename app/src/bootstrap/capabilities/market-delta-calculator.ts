// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/market-delta-calculator`
 * Purpose: Node calculators of the market-level return delta between ONE declared Cogni wallet and
 *   its declared copy target over markets that finished in the last N days, plus the follow rate:
 *   `poly.market-delta@1` (story.5027, Data API walk, percentage points) and
 *   `poly.market-delta@2` (story.5031, a client of the saved-rows capability, percent).
 * Scope: @1: thin adapter: two bounded public reads, then the shared pure `summarizeMarketDelta`.
 *   @2: no Data API call; it reads the SQL aggregate of `poly.account.market-deltas.v1` through an
 *   injected reader (production: `node-ai` over the app role, `market-delta-node-ai-reader.ts`).
 * Invariants:
 *   - PUBLIC_DATA_ONLY: both books come from the public Data API v2 CLOSED
 *     positions of on-chain addresses declared in the metric definition. No private
 *     DB read, so no grant check (same basis as `poly.wallet-pnl@1`).
 *   - WHOLE_TARGET_BOOK: the target read is its whole CLOSED book with
 *     `last_event_at` in the window plus a lookback, never a cohort of
 *     markets we hold. Market grain is the event, as in the dashboard Markets view. Saved target
 *     facts are scoped to our markets, so a metric on them is circular.
 *   - UNKNOWN_IS_NOT_ZERO: fewer than MIN_COMPARABLE_MARKETS comparable markets is
 *     `insufficient_history`; zero target markets is `zero_denominator`; a blown
 *     request budget is `incomplete_or_invalid_source`; other failures throw.
 *   - RESOLVED_INCLUDES_UNREDEEMED: each book is CLOSED rows plus the REDEEMABLE
 *     cohort settled at price 0/1; CLOSED alone omits unredeemed losers.
 *   - ONE_READ_PER_WINDOW: the outputs of one (wallet, target, days) share one read
 *     for BOOK_CACHE_TTL_MS, so four metrics cost one walk per hour.
 *   - BOUNDED: at most MAX_CLOSED_PAGES + MAX_REDEEMABLE_PAGES pages of 1000 rows per
 *     wallet. Residual gaps: hedge legs sold more than 2d before the window and
 *     unredeemed positions entered more than 30d before it are missed.
 *   - (@2) ONE_CALCULATOR: every value is a field of the capability aggregate over saved rows; this
 *     file computes no return, gap, share or fee.
 *   - (@2) METRIC_READS_NEED_A_GRANT: no owner grant to `node-ai` gives `metric_authority_unavailable`.
 *   - (@2) UNKNOWN_IS_UNAVAILABLE: a newest complete run older than 90 minutes (or never run) gives
 *     `incomplete_or_invalid_source`; an undefined share gives `zero_denominator`; a median below 20
 *     comparable markets gives `insufficient_history`. Never a 0 reading.
 *   - (@2) PERCENT_UNITS: shares, gaps and the fee share are in %, fees in USDC.
 * Side-effects: IO (@1: HTTPS GETs to data-api.polymarket.com per compute; @2: app-role DB reads)
 * Links: https://poly.cognidao.org/work/items/story.5027, https://data-api.polymarket.com/v2/docs
 * @public
 */

import { PolymarketDataApiClient } from "@cogni/poly-market-provider/adapters/polymarket";
import type { MetricCalculator, MetricSample } from "@cogni-dao/metrics";
import { z } from "zod";
import {
	type ClosedPositionRow,
	isResolvedRow,
	MARKET_DELTA_THRESHOLD_PP,
	MIN_COMPARABLE_MARKETS,
	summarizeMarketDelta,
} from "@/features/wallet-analysis/server/market-delta";

import type {
	MarketDeltaAggregateReader,
	MarketDeltaAggregateResult,
} from "./market-delta-node-ai-reader";

export const MARKET_DELTA_CALCULATOR_ID = "poly.market-delta@1";
export const MARKET_DELTA_V2_CALCULATOR_ID = "poly.market-delta@2";
/** Page ceilings per wallet; a whale target (RN1) closes ~9k positions a week. */
const MAX_CLOSED_PAGES = 30;
const MAX_REDEEMABLE_PAGES = 20;
/** CLOSED rows (last event = sell/redeem) are read this far before the window. */
const CLOSED_LOOKBACK_SECONDS = 2 * 86_400;
/**
 * REDEEMABLE rows carry the last TRADE as `last_event_at`, which can precede the
 * resolution by days; they are read this far back and chosen by `end_date`.
 */
const REDEEMABLE_LOOKBACK_SECONDS = 30 * 86_400;
/** The four outputs of one definition set share one read per window. */
const BOOK_CACHE_TTL_MS = 10 * 60_000;

export const MARKET_DELTA_BUDGET = {
	timeoutMs: 90_000,
	maxSourceCalls: (MAX_CLOSED_PAGES + MAX_REDEEMABLE_PAGES) * 2,
	maxRows: (MAX_CLOSED_PAGES + MAX_REDEEMABLE_PAGES) * 1000 * 2,
	maxResponseBytes: 128 * 1024 * 1024,
} as const;

const OUTPUTS = {
	within_10pp_share: { unit: "ratio", display: "progress" },
	within_threshold_share: { unit: "ratio", display: "progress" },
	median_abs_gap_pp: { unit: "pp", display: "volume" },
	follow_rate: { unit: "ratio", display: "progress" },
	comparable_markets: { unit: "markets", display: "volume" },
} as const;
type Output = keyof typeof OUTPUTS;

const address = z.string().regex(/^0x[0-9a-f]{40}$/, "lowercase 0x-prefixed address");
export const MarketDeltaParamsSchema = z.strictObject({
	wallet: address,
	target: address,
	days: z.number().int().min(1).max(30),
	output: z.enum(Object.keys(OUTPUTS) as [Output, ...Output[]]),
	/** Faithful-market bound for `within_threshold_share`, in percentage points. */
	threshold_pp: z.number().min(0.1).max(10).optional(),
});

/** `within_10pp_share` stays fixed at 10pp; `within_threshold_share` uses `threshold_pp`. */
function thresholdFor(p: z.infer<typeof MarketDeltaParamsSchema>): number {
	return p.output === "within_threshold_share"
		? (p.threshold_pp ?? MARKET_DELTA_THRESHOLD_PP)
		: MARKET_DELTA_THRESHOLD_PP;
}

type BookClient = Pick<PolymarketDataApiClient, "listUserPositionsV2InWindow">;
type Book = { positions: ClosedPositionRow[]; requestCount: number };

export function createMarketDeltaCalculator(deps?: {
	client?: BookClient;
}): MetricCalculator {
	const client = deps?.client ?? new PolymarketDataApiClient();
	const cache = new Map<string, { at: number; books: Promise<readonly [Book, Book]> }>();
	const shape = (params: unknown) =>
		OUTPUTS[MarketDeltaParamsSchema.parse(params).output];
	return {
		id: MARKET_DELTA_CALCULATOR_ID,
		unit: "ratio",
		unitFor: (params) => shape(params).unit,
		display: "progress",
		displayFor: (params) => shape(params).display,
		windowSeconds: (params) => MarketDeltaParamsSchema.parse(params).days * 86_400,
		paramsSchema: MarketDeltaParamsSchema,
		budget: MARKET_DELTA_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = MarketDeltaParamsSchema.parse(params);
			const unit = OUTPUTS[p.output].unit;
			const watermark = [{ source: "polymarket.data-api.v2", asOf: ctx.window.end }];
			const windowRef = `polymarket:v2:positions:closed:${p.wallet}~${p.target}:${ctx.window.start}..${ctx.window.end}`;
			const endSec = Math.floor(Date.parse(ctx.window.end) / 1000);
			const windowStartSec = Math.floor(Date.parse(ctx.window.start) / 1000);
			const walk = (wallet: string, status: "CLOSED" | "REDEEMABLE") =>
				ctx.read((signal) =>
					client.listUserPositionsV2InWindow(wallet, {
						status,
						start:
							windowStartSec -
							(status === "CLOSED" ? CLOSED_LOOKBACK_SECONDS : REDEEMABLE_LOOKBACK_SECONDS),
						end: endSec,
						maxRequests: status === "CLOSED" ? MAX_CLOSED_PAGES : MAX_REDEEMABLE_PAGES,
						signal,
					}),
				);
			// Resolved = CLOSED plus settled-but-unredeemed rows (unredeemed losers).
			const readBook = async (wallet: string) => {
				const [closed, redeemable] = [await walk(wallet, "CLOSED"), await walk(wallet, "REDEEMABLE")];
				return {
					positions: [...closed.positions, ...redeemable.positions].filter(isResolvedRow),
					requestCount: closed.requestCount + redeemable.requestCount,
				};
			};
			const key = `${p.wallet}:${p.target}:${p.days}`;
			const cached = cache.get(key);
			const pair =
				cached && Date.now() - cached.at < BOOK_CACHE_TTL_MS
					? cached.books
					: (async () => [await readBook(p.wallet), await readBook(p.target)] as const)();
			if (pair !== cached?.books) {
				cache.set(key, { at: Date.now(), books: pair });
				pair.catch(() => cache.delete(key));
			}
			let books: Awaited<typeof pair>;
			try {
				books = await pair;
			} catch (error) {
				if ((error as { reason?: unknown })?.reason !== "request_budget") throw error;
				return {
					value: 0,
					unit,
					complete: false,
					reason: "incomplete_or_invalid_source",
					sourceWatermarks: watermark,
					evidenceRefs: [windowRef, "request_budget"],
				};
			}
			const s = summarizeMarketDelta({
				ours: books[0].positions,
				target: books[1].positions,
				windowStart: new Date(ctx.window.start),
				windowEnd: new Date(ctx.window.end),
				thresholdPp: thresholdFor(p),
			});
			const evidenceRefs = [
				windowRef,
				`rows=${books[0].positions.length}/${books[1].positions.length},requests=${books[0].requestCount + books[1].requestCount}`,
				`markets:target=${s.targetMarkets},ours=${s.ourMarkets},comparable=${s.comparableMarkets}`,
				`threshold_pp=${thresholdFor(p)},min_comparable=${MIN_COMPARABLE_MARKETS},mean_abs_gap_pp=${s.meanAbsGapPp}`,
			];
			const value =
				p.output === "comparable_markets"
					? s.comparableMarkets
					: p.output === "follow_rate"
						? s.followRate
						: p.output === "median_abs_gap_pp"
							? s.medianAbsGapPp
							: s.withinThresholdShare;
			if (value === null)
				return {
					value: 0,
					unit,
					complete: false,
					reason: p.output === "follow_rate" ? "zero_denominator" : "insufficient_history",
					sourceWatermarks: watermark,
					evidenceRefs,
				};
			return { value, unit, complete: Number.isFinite(value), sourceWatermarks: watermark, evidenceRefs };
		},
	};
}

// ─── poly.market-delta@2 ────────────────────────────────────────────────────

export const MARKET_DELTA_V2_BUDGET = {
	timeoutMs: 20_000,
	maxSourceCalls: 2,
	maxRows: 10,
	maxResponseBytes: 256 * 1024,
} as const;

const OUTPUTS_V2 = {
	within_threshold_share: { unit: "%", display: "progress" },
	within_threshold_share_of_comparable: { unit: "%", display: "progress" },
	follow_rate: { unit: "%", display: "progress" },
	median_abs_gap: { unit: "%", display: "volume" },
	fee_share: { unit: "%", display: "volume" },
	fees_usdc: { unit: "usdc", display: "volume" },
	eligible_markets: { unit: "markets", display: "volume" },
	comparable_markets: { unit: "markets", display: "volume" },
} as const;
type OutputV2 = keyof typeof OUTPUTS_V2;

export const MarketDeltaV2ParamsSchema = z.strictObject({
	wallet: address,
	target: address,
	days: z.number().int().min(1).max(30),
	output: z.enum(Object.keys(OUTPUTS_V2) as [OutputV2, ...OutputV2[]]),
	/** Faithful-market bound for the two within-threshold shares, in percent. */
	threshold_pct: z.number().min(0.1).max(100).optional(),
});

/** The outputs of one definition set share one capability call per window. */
const AGGREGATE_CACHE_TTL_MS = 2 * 60_000;
/** The writer's hourly CLOSED window. A window that starts inside it is unaffected by a pending backfill. */
const PROVISIONAL_SAFE_WINDOW_MS = 9 * 24 * 60 * 60 * 1000;
const SOURCE_V2 = "poly_market_delta_rows";

export function createMarketDeltaV2Calculator(deps: {
	read: MarketDeltaAggregateReader;
}): MetricCalculator {
	const cache = new Map<
		string,
		{ at: number; result: Promise<MarketDeltaAggregateResult> }
	>();
	const shape = (params: unknown) =>
		OUTPUTS_V2[MarketDeltaV2ParamsSchema.parse(params).output];
	return {
		id: MARKET_DELTA_V2_CALCULATOR_ID,
		unit: "%",
		unitFor: (params) => shape(params).unit,
		display: "progress",
		displayFor: (params) => shape(params).display,
		windowSeconds: (params) => MarketDeltaV2ParamsSchema.parse(params).days * 86_400,
		paramsSchema: MarketDeltaV2ParamsSchema,
		budget: MARKET_DELTA_V2_BUDGET,
		compute: async (params, ctx): Promise<MetricSample> => {
			const p = MarketDeltaV2ParamsSchema.parse(params);
			const unit = OUTPUTS_V2[p.output].unit;
			const thresholdPct = p.threshold_pct ?? MARKET_DELTA_THRESHOLD_PCT_V2;
			const windowRef = `poly_market_delta_rows:v2:${p.wallet}~${p.target}:${ctx.window.start}..${ctx.window.end}`;
			const unavailable = (
				reason: NonNullable<MetricSample["reason"]>,
				evidenceRefs: string[],
				asOf: string | null = ctx.window.end,
			): MetricSample => ({
				value: 0,
				unit,
				complete: false,
				reason,
				sourceWatermarks: [{ source: SOURCE_V2, asOf }],
				evidenceRefs,
			});

			const key = `${p.wallet}:${p.target}:${ctx.window.start}:${ctx.window.end}:${thresholdPct}`;
			const cached = cache.get(key);
			const pending =
				cached && Date.now() - cached.at < AGGREGATE_CACHE_TTL_MS
					? cached.result
					: ctx.read(() =>
							deps.read({
								wallet: p.wallet,
								target: p.target,
								windowStart: ctx.window.start,
								windowEnd: ctx.window.end,
								thresholdPct,
							}),
						);
			if (pending !== cached?.result) {
				cache.set(key, { at: Date.now(), result: pending });
				pending.catch(() => cache.delete(key));
			}
			const result = await pending;
			if (result.status === "failed") throw new Error("market_delta_read_failed");
			if (result.status === "authority_unavailable") {
				return unavailable("metric_authority_unavailable", [windowRef, "no_account_read_grant"]);
			}

			const { aggregate: a, freshness } = result;
			const runRefs = freshness.runs.map((run) => `run:${run.run_id}`);
			const evidenceRefs = [
				windowRef,
				...runRefs,
				`markets:eligible=${a.eligible_markets},comparable=${a.comparable_markets}`,
				`threshold_pct=${a.threshold_pct},min_comparable=${a.min_comparable},mean_abs_gap_pct=${a.mean_abs_gap_pct ?? "unavailable"}`,
				`freshness=${freshness.status},age_seconds=${freshness.age_seconds ?? "none"}`,
			];
			const oldestRun =
				freshness.runs.map((run) => run.ended_at).sort()[0] ?? null;
			// The newest complete run is too old (or a wallet never ran): rows are not current.
			// `provisional` (a backfill is pending) only matters for a window that reaches before the
			// writer's 9-day CLOSED window; a window inside it (the 7-day KPI) reads the same rows.
			const windowInsideHourlyWindows =
				Date.parse(ctx.window.start) >= Date.now() - PROVISIONAL_SAFE_WINDOW_MS;
			if (
				freshness.status !== "fresh" &&
				!(freshness.status === "provisional" && windowInsideHourlyWindows)
			) {
				return unavailable("incomplete_or_invalid_source", evidenceRefs, oldestRun);
			}
			const values: Record<OutputV2, number | null> = {
				within_threshold_share: a.within_threshold_share_pct,
				within_threshold_share_of_comparable: a.within_threshold_share_of_comparable_pct,
				follow_rate: a.follow_rate_pct,
				median_abs_gap: a.median_abs_gap_pct,
				fee_share: a.fee_share_pct,
				fees_usdc: a.eligible_markets > 0 ? a.our_fees_usdc : null,
				eligible_markets: a.eligible_markets,
				comparable_markets: a.comparable_markets,
			};
			const value = values[p.output];
			if (value === null || !Number.isFinite(value)) {
				return unavailable(
					p.output === "median_abs_gap" && a.eligible_markets > 0
						? "insufficient_history"
						: "zero_denominator",
					evidenceRefs,
					oldestRun,
				);
			}
			return {
				value,
				unit,
				complete: true,
				sourceWatermarks: [{ source: SOURCE_V2, asOf: oldestRun }],
				evidenceRefs,
			};
		},
	};
}

/** The default faithful-market bound of @2, in percent; equals the capability default. */
const MARKET_DELTA_THRESHOLD_PCT_V2 = 10;
