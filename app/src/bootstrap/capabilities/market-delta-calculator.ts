// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/capabilities/market-delta-calculator`
 * Purpose: Node calculator `poly.market-delta@1`: market-level return delta between
 *   ONE declared Cogni wallet and its declared copy target over markets that
 *   finished in the last N days, plus the follow rate (story.5027).
 * Scope: Thin adapter: two bounded public reads, then the shared pure
 *   `summarizeMarketDelta`.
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
 * Side-effects: IO (HTTPS GETs to data-api.polymarket.com per compute)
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

export const MARKET_DELTA_CALCULATOR_ID = "poly.market-delta@1";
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
