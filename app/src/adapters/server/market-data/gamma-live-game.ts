// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/gamma-live-game`
 * Purpose: Read the live game state of sports moneyline and total markets from
 *   the public Gamma `/markets` endpoint (task.1791071054, task.1791071078):
 *   the nested event's `startTime`, `ended` and `period`, translated into the
 *   shared `SportsEventState`, plus each market's volume and outcome prices.
 * Scope: Public HTTP reads plus a pure zod parse. No env, no logging, no DB.
 *   One condition read is about 6 KB; the moneyline list is one bounded page;
 *   the NBA totals list is at most four pages and each soccer list (moneylines,
 *   spreads) at most three, highest volume first.
 * Invariants:
 *   - UNKNOWN_IS_UNAVAILABLE — a failed or malformed read throws; a market
 *     without a nested event has `state: null`, never a guessed start.
 *   - LIVE_RULE_IS_THE_CALLER'S — this adapter reports facts; "live" is
 *     decided downstream (`startedAt` past and `ended !== true`).
 * Side-effects: IO (HTTPS to gamma-api.polymarket.com).
 * Links: task.1791071054, task.1791071078, https://poly.cognidao.org/knowledge/inbox/contrib-poly-local-canonical-cognition-04409ecf
 * @public
 */

import type { SportsEventState } from "@cogni/poly-market-provider/adapters/polymarket";
import { z } from "zod";

const DEFAULT_GAMMA_BASE_URL = "https://gamma-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 5_000;
const MONEYLINE_PAGE_LIMIT = 100;
/** Gamma caps a `/markets` page at 100 rows. */
const PAGE_LIMIT = 100;
/** Gamma's NBA tag: bounds the totals list to NBA games. */
export const GAMMA_NBA_TAG_ID = "745";
/** Totals pages read per list, highest volume first (about 30 lines per game). */
const TOTALS_MAX_PAGES = 4;
/** Gamma's soccer tag: every league's games carry it. */
export const GAMMA_SOCCER_TAG_ID = "100350";
/** Soccer pages read per market type, highest volume first. */
const SOCCER_MAX_PAGES = 3;
/**
 * The ranked universe (task.1791071081) pages each list until Gamma runs out
 * of rows; this is only a safety bound (6,000 rows per list). A list that
 * reaches it is reported as truncated, never silently cut. A Saturday slate
 * held 2,900 open totals rows in band 1 (2026-12-19), past the old 2,500 bound.
 */
export const GAMMA_UNIVERSE_MAX_PAGES = 60;
/** Rows one list can return before it counts as truncated. */
export const GAMMA_UNIVERSE_PAGE_CAP_ROWS =
	GAMMA_UNIVERSE_MAX_PAGES * PAGE_LIMIT;
/** Band 1 minimum future horizon for esports/mid-window `endDate` (start + 6 h). */
const GAMMA_UNIVERSE_BAND1_MIN_PAD_MS = 12 * 3_600_000;
/** Band 2 offset bounds for sports whose `endDate` is `startTime + 7 d` (tennis, cricket, KBL). */
const GAMMA_UNIVERSE_BAND2_OFFSET_MIN_MS = 6 * 86_400_000;
const GAMMA_UNIVERSE_BAND2_OFFSET_MAX_MS = 7 * 86_400_000;
/** The market types the ranked universe lists for every sport. */
const UNIVERSE_MARKET_TYPES = Object.freeze(["moneyline", "spreads", "totals"]);

/** One Gamma `/markets/keyset` page. */
const gammaKeysetPageSchema = z.object({
	markets: z.array(z.unknown()),
	next_cursor: z.string().nullish(),
});

/** The ranked universe's read: every row, and which lists hit the bound. */
export interface GammaSportsUniverse {
	readonly markets: GammaMarketGame[];
	/** `<soccer|all>:<type>` → rows read, for each list that hit the page bound. */
	readonly truncatedByType: Readonly<Record<string, number>>;
	readonly pageCapRows: number;
}

/** An end-date window of Gamma's `end_date_min` / `end_date_max` filters. */
export interface GammaEndDateWindow {
	readonly endDateMin: Date;
	readonly endDateMax: Date;
}

/**
 * The universe's two end-date bands: every list reads band 1; the 7-day
 * moneyline buffer (tennis, cricket, KBL list `endDate = start + 7 d`) reads
 * band 2.
 */
export interface SportsUniverseBands {
	readonly band1: GammaEndDateWindow;
	readonly band2: GammaEndDateWindow;
}

/** A banded universe read: every row, the band it was listed in, and the pages read. */
export interface GammaSportsUniverseRead extends GammaSportsUniverse {
	readonly bands: SportsUniverseBands;
	/** conditionId → the bands of every list that listed the row. */
	readonly bandsOf: ReadonlyMap<string, ReadonlySet<1 | 2>>;
	/** Gamma requests the read spent (keyset pages over every list). */
	readonly pages: number;
}

/** Pure: the bands a caller's window reads at `nowMs` (task.1791071081 band math). */
export function sportsUniverseBands(
	window: GammaEndDateWindow,
	nowMs: number,
): SportsUniverseBands {
	return {
		band1: {
			endDateMin: window.endDateMin,
			endDateMax: new Date(
				Math.max(
					window.endDateMax.getTime(),
					nowMs + GAMMA_UNIVERSE_BAND1_MIN_PAD_MS,
				),
			),
		},
		band2: {
			endDateMin: new Date(
				window.endDateMin.getTime() + GAMMA_UNIVERSE_BAND2_OFFSET_MIN_MS,
			),
			endDateMax: new Date(
				window.endDateMax.getTime() + GAMMA_UNIVERSE_BAND2_OFFSET_MAX_MS,
			),
		},
	};
}

/**
 * Pure: the rows of a covering read that a read of `bands` would list — each
 * row kept when its `endDate` falls in the band of any list that listed it
 * (inclusive, Gamma's filter). A row without a parsable `endDate` is kept:
 * Gamma listed it, and nothing places it outside. Truncation is passed through
 * unchanged: the shared source serves a truncated read only to callers whose
 * bands equal the read's (task.1791071173), where the slice is the whole read.
 */
export function sliceSportsUniverse(
	read: GammaSportsUniverseRead,
	bands: SportsUniverseBands,
): GammaSportsUniverse {
	const markets = read.markets.filter((game) => {
		const endMs = Date.parse(game.endDate ?? "");
		if (!Number.isFinite(endMs)) return true;
		const listed = read.bandsOf.get(game.conditionId) ?? new Set([1]);
		return [...listed].some((index) => {
			const band = index === 2 ? bands.band2 : bands.band1;
			return (
				endMs >= band.endDateMin.getTime() &&
				endMs <= band.endDateMax.getTime()
			);
		});
	});
	return {
		markets,
		truncatedByType: read.truncatedByType,
		pageCapRows: read.pageCapRows,
	};
}

const GAMMA_NOT_STARTED_PERIODS: ReadonlySet<string> = new Set([
	"NS",
	"PRE",
	"PREGAME",
	"SCHEDULED",
	"NOT_STARTED",
]);
/** Series lifecycle-feed probe bounds (bug.5345): zero sport-name literals. */
const LIFECYCLE_FEED_CLOSED_LIMIT = 25;
const LIFECYCLE_FEED_PAST_START_BUFFER_MS = 24 * 3_600_000;
const LIFECYCLE_FEED_MIN_CLOSED_SAMPLE = 3;
const LIFECYCLE_FEED_KNOWN_TTL_MS = 6 * 3_600_000;
const LIFECYCLE_FEED_UNKNOWN_TTL_MS = 5 * 60_000;
const LIFECYCLE_FEED_PROBE_CONCURRENCY = 4;
const LIFECYCLE_FEED_PROBE_ERROR_LOG_EVERY_MS = 60_000;

/** Upstream series telemetry capability inferred from closed past events (bug.5345). */
export type GammaMarketLifecycleFeed = "live" | "none" | "unknown";

const GammaSeriesClosedEventsSchema = z.array(
	z
		.object({
			startTime: z.string().nullish(),
			ended: z.boolean().nullish(),
			period: z.string().nullish(),
			score: z.string().nullish(),
			finishedTimestamp: z.string().nullish(),
		})
		.passthrough(),
);

/**
 * Pure (bug.5345): classify whether a Gamma series emits live/final telemetry
 * from its recent closed events. Only events whose `startTime` is at least 24 h
 * before `nowMs` count (clears future cancelled `-old` rows without relying on
 * 7-day padded `endDate`). Any telemetry -> `"live"`; `>= 3` past closed events
 * with zero telemetry -> `"none"`; fewer than 3 past events (e.g. brand-new
 * league or high-volume `>25/day` series) -> `"unknown"` (fail-safe).
 */
export function classifySeriesLifecycleFeedFromEvents(
	events: readonly {
		readonly startTime?: string | null | undefined;
		readonly ended?: boolean | null | undefined;
		readonly period?: string | null | undefined;
		readonly score?: string | null | undefined;
		readonly finishedTimestamp?: string | null | undefined;
	}[],
	nowMs: number,
): GammaMarketLifecycleFeed {
	const cutoffMs = nowMs - LIFECYCLE_FEED_PAST_START_BUFFER_MS;
	let pastCount = 0;
	for (const event of events) {
		const startMs = event.startTime ? Date.parse(event.startTime) : Number.NaN;
		if (!Number.isFinite(startMs) || startMs > cutoffMs) continue;
		pastCount += 1;
		const normalizedPeriod = event.period?.trim().toUpperCase() || null;
		const hasTelemetry =
			event.ended === true ||
			(event.finishedTimestamp?.trim() ?? "") !== "" ||
			(event.score?.trim() ?? "") !== "" ||
			(normalizedPeriod !== null &&
				!GAMMA_NOT_STARTED_PERIODS.has(normalizedPeriod));
		if (hasTelemetry) return "live";
	}
	return pastCount >= LIFECYCLE_FEED_MIN_CLOSED_SAMPLE ? "none" : "unknown";
}
const GAMMA_TERMINAL_OR_POSTPONED_PERIODS: ReadonlySet<string> = new Set([
	"POST",
	"PPD",
	"CAN",
	"CANC",
	"CANCELLED",
	"DELAYED",
	"ABD",
	"SUSP",
	// bug.5323: Gamma reports a suspended ITF match as period "SUS" with live true and
	// ended false; it stays that way until the match resumes, so it is not live.
	"SUS",
	"FT",
	"VFT",
	"FINAL",
	"AOT",
	"AET",
	"WO",
	"RET",
]);
const GAMMA_SOCCER_OPENING_LIVE_PERIODS: ReadonlySet<string> = new Set([
	"1H",
	"LIVE",
]);
const GAMMA_SOCCER_LIVE_PERIODS: ReadonlySet<string> = new Set([
	"1H",
	"HT",
	"2H",
	"ET",
	"BT",
	"PEN",
]);

/** Normalized sport-agnostic lifecycle stage emitted by `GammaLiveGameClient`. */
export type GammaMarketLifecyclePhase = "pre_start" | "live" | "terminal";

export interface ClassifyGammaLifecycleInput {
	readonly closed?: boolean | null | undefined;
	readonly ended?: boolean | null | undefined;
	readonly period?: string | null | undefined;
	readonly live?: boolean | null | undefined;
	readonly startedAt?: string | null | undefined;
	readonly requiresLivePeriod: boolean;
	readonly nowMs?: number | null | undefined;
}

export interface GammaNormalizedLifecycle {
	readonly lifecyclePhase: GammaMarketLifecyclePhase;
	readonly requiresLivePeriod: boolean;
	readonly openingLive: boolean;
}

/**
 * Pure adapter-boundary translation from raw Gamma telemetry (`period`, `ended`,
 * `live`, `closed`, `startedAt`, tag `100350` period-gating) into normalized
 * `pre_start | live | terminal` phases so the downstream engine needs zero
 * sport-specific period or `"soccer"` lifecycle branching.
 */
export function classifyGammaMarketLifecycle(
	input: ClassifyGammaLifecycleInput,
): GammaNormalizedLifecycle {
	const normalizedPeriod = input.period?.trim().toUpperCase() || null;
	const ended = input.ended ?? null;
	if (
		input.closed === true ||
		ended === true ||
		(normalizedPeriod !== null &&
			GAMMA_TERMINAL_OR_POSTPONED_PERIODS.has(normalizedPeriod))
	) {
		return {
			lifecyclePhase: "terminal",
			requiresLivePeriod: input.requiresLivePeriod,
			openingLive: false,
		};
	}
	if (
		normalizedPeriod !== null &&
		GAMMA_NOT_STARTED_PERIODS.has(normalizedPeriod)
	) {
		return {
			lifecyclePhase: "pre_start",
			requiresLivePeriod: input.requiresLivePeriod,
			openingLive: false,
		};
	}
	if (input.requiresLivePeriod) {
		const isOpeningPeriod =
			normalizedPeriod !== null &&
			GAMMA_SOCCER_OPENING_LIVE_PERIODS.has(normalizedPeriod);
		const isLivePeriod =
			normalizedPeriod !== null &&
			GAMMA_SOCCER_LIVE_PERIODS.has(normalizedPeriod);
		if (ended === false && isLivePeriod) {
			return {
				lifecyclePhase: "live",
				requiresLivePeriod: true,
				openingLive: isOpeningPeriod,
			};
		}
		return {
			lifecyclePhase: "pre_start",
			requiresLivePeriod: true,
			openingLive: isOpeningPeriod,
		};
	}
	const startedAtMs = input.startedAt
		? Date.parse(input.startedAt)
		: Number.NaN;
	const nowMs = input.nowMs;
	const clockStarted =
		nowMs !== null &&
		nowMs !== undefined &&
		Number.isFinite(nowMs) &&
		Number.isFinite(startedAtMs) &&
		startedAtMs <= nowMs;
	const explicitLive =
		ended === false && (normalizedPeriod === "LIVE" || input.live === true);
	const clockLive = clockStarted && ended === false;
	if (explicitLive || clockLive) {
		return {
			lifecyclePhase: "live",
			requiresLivePeriod: false,
			openingLive: true,
		};
	}
	return {
		lifecyclePhase: "pre_start",
		requiresLivePeriod: false,
		openingLive: normalizedPeriod !== null,
	};
}

const GammaGameMarketSchema = z
	.object({
		conditionId: z.string().min(1),
		question: z.string().nullish(),
		slug: z.string().nullish(),
		sportsMarketType: z.string().nullish(),
		/** JSON-encoded string arrays, index-aligned. */
		outcomes: z.string().nullish(),
		clobTokenIds: z.string().nullish(),
		acceptingOrders: z.boolean().nullish(),
		closed: z.boolean().nullish(),
		endDate: z.string().nullish(),
		volumeNum: z.number().nullish(),
		orderPriceMinTickSize: z.number().nullish(),
		/** JSON-encoded string array of prices, index-aligned with the outcomes. */
		outcomePrices: z.string().nullish(),
		/** Top of book of the first outcome, and resting liquidity (task.1791071081). */
		bestBid: z.number().nullish(),
		bestAsk: z.number().nullish(),
		liquidityNum: z.number().nullish(),
		negRisk: z.boolean().nullish(),
		events: z
			.array(
				z
					.object({
						id: z.union([z.string(), z.number()]).transform(String),
						title: z.string().nullish(),
						slug: z.string().nullish(),
						seriesSlug: z.string().nullish(),
						startTime: z.string().nullish(),
						live: z.boolean().nullish(),
						ended: z.boolean().nullish(),
						period: z.string().nullish(),
						elapsed: z.unknown().optional(),
						score: z.string().nullish(),
						finishedTimestamp: z.string().nullish(),
					})
					.passthrough(),
			)
			.nullish(),
	})
	.passthrough();

export const GammaGameMarketsReplySchema = z.array(GammaGameMarketSchema);

/** One moneyline market with the game state of its event. */
export interface GammaMarketGame {
	readonly conditionId: string;
	readonly marketTitle?: string | null;
	readonly marketSlug: string | null;
	readonly sportsMarketType: string | null;
	readonly acceptingOrders: boolean | null;
	readonly closed: boolean | null;
	readonly endDate: string | null;
	readonly eventId: string | null;
	readonly eventTitle?: string | null;
	readonly eventSlug: string | null;
	/** Outcome tokens in venue order; null when Gamma's arrays are missing or misaligned. */
	readonly tokens: readonly { tokenId: string; outcome: string }[] | null;
	/** null when the market carries no nested event. */
	readonly state: SportsEventState | null;
	/** Optional live game clock string (e.g., `"03:22"` or `"67'"`) from nested event `elapsed`; null when absent/non-string. */
	readonly elapsed?: string | null;
	/** Lifetime traded volume, USD; null when Gamma omits it. */
	readonly volumeUsd: number | null;
	/** Gamma's minimum price tick; null when omitted. */
	readonly tickSize: number | null;
	/** The sport tag the list read it under (`soccer`, `nba`), else the `eventSlug` league prefix. */
	readonly sportTag: string | null;
	/** Gamma nested event `seriesSlug` (lowercase), used for lifecycle-feed capability checks. */
	readonly seriesSlug?: string | null;
	/** Cached upstream series telemetry capability (`live` | `none` | `unknown`). */
	readonly lifecycleFeed?: GammaMarketLifecycleFeed;
	/** Adapter-normalized lifecycle stage (`pre_start` | `live` | `terminal`). */
	readonly lifecyclePhase?: GammaMarketLifecyclePhase;
	/** True when this market belongs to a period-gated feed (e.g. Gamma soccer tag `100350`). */
	readonly requiresLivePeriod?: boolean;
	/** True only for opening-kickoff live phases (`1H` for period-gated markets); `HT`/`2H` keep `openingLive: false`. */
	readonly openingLive?: boolean;
	/**
	 * Gamma's outcome prices in token order (a resolved market reads 1 and 0);
	 * null when missing, misaligned with the tokens or not numbers in [0, 1].
	 */
	readonly outcomePrices: readonly number[] | null;
	/** Gamma's best bid and ask of the first outcome; null when omitted. */
	readonly bestBid: number | null;
	readonly bestAsk: number | null;
	/** Gamma's resting book liquidity, USD; null when omitted. */
	readonly liquidityUsd: number | null;
	/** A neg-risk market (one outcome of a multi-outcome event); null when omitted. */
	readonly negRisk: boolean | null;
	/** Outcome tokens listed; null when Gamma's arrays are missing or misaligned. */
	readonly outcomeCount: number | null;
}

function stringArray(raw: string | null | undefined): string[] | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) && parsed.every((v) => typeof v === "string")
			? (parsed as string[])
			: null;
	} catch {
		return null;
	}
}

/** Index-aligned outcome tokens, or null when the arrays disagree. */
function outcomeTokens(
	outcomes: string | null | undefined,
	clobTokenIds: string | null | undefined,
): { tokenId: string; outcome: string }[] | null {
	const names = stringArray(outcomes);
	const ids = stringArray(clobTokenIds);
	if (!names || !ids || names.length !== ids.length || ids.length === 0) {
		return null;
	}
	return ids.map((tokenId, index) => ({
		tokenId,
		outcome: names[index] as string,
	}));
}

/** Index-aligned outcome prices in [0, 1], or null when unusable. */
function outcomePriceList(
	raw: string | null | undefined,
	tokens: readonly unknown[] | null,
): number[] | null {
	const prices = stringArray(raw)?.map(Number) ?? null;
	if (!prices || !tokens || prices.length !== tokens.length) return null;
	return prices.every((p) => Number.isFinite(p) && p >= 0 && p <= 1)
		? prices
		: null;
}

export interface ParseGammaMarketGamesOptions {
	readonly nowMs?: number;
	readonly resolveSport?: (market: {
		readonly conditionId: string;
		readonly eventSlug: string | null;
	}) => {
		readonly sportTag?: string | null;
		readonly requiresLivePeriod?: boolean;
	};
}

/** Pure: translate a Gamma `/markets` reply. Throws on a malformed reply. */
export function parseGammaMarketGames(
	body: unknown,
	options?: ParseGammaMarketGamesOptions,
): GammaMarketGame[] {
	return GammaGameMarketsReplySchema.parse(body).map((market) => {
		const event = market.events?.[0];
		const eventSlug = event?.slug ?? null;
		const tokens = outcomeTokens(market.outcomes, market.clobTokenIds);
		const slugSport = eventSlug?.split("-")[0]?.trim().toLowerCase() || null;
		const resolved = options?.resolveSport?.({
			conditionId: market.conditionId,
			eventSlug,
		});
		const sportTag = resolved?.sportTag ?? slugSport;
		const requiresLivePeriod =
			resolved?.requiresLivePeriod ?? sportTag === "soccer";
		const lifecycle = classifyGammaMarketLifecycle({
			closed: market.closed,
			ended: event?.ended,
			period: event?.period,
			live: event?.live,
			startedAt: event?.startTime,
			requiresLivePeriod,
			nowMs: options?.nowMs,
		});
		return {
			conditionId: market.conditionId,
			marketTitle: market.question?.trim() || null,
			marketSlug: market.slug ?? null,
			sportsMarketType: market.sportsMarketType ?? null,
			acceptingOrders: market.acceptingOrders ?? null,
			closed: market.closed ?? null,
			endDate: market.endDate ?? null,
			eventId: event?.id ?? null,
			eventTitle: event?.title?.trim() || null,
			eventSlug,
			tokens,
			volumeUsd: market.volumeNum ?? null,
			tickSize: market.orderPriceMinTickSize ?? null,
			sportTag,
			seriesSlug: event?.seriesSlug?.trim().toLowerCase() || null,
			lifecyclePhase: lifecycle.lifecyclePhase,
			requiresLivePeriod: lifecycle.requiresLivePeriod,
			openingLive: lifecycle.openingLive,
			outcomePrices: outcomePriceList(market.outcomePrices, tokens),
			bestBid: market.bestBid ?? null,
			bestAsk: market.bestAsk ?? null,
			liquidityUsd: market.liquidityNum ?? null,
			negRisk: market.negRisk ?? null,
			outcomeCount: tokens?.length ?? null,
			elapsed:
				typeof event?.elapsed === "string" && event.elapsed.trim().length > 0
					? event.elapsed.trim()
					: null,
			state: event
				? {
						teams: [],
						period: event.period ?? null,
						ended: event.ended ?? null,
						score: event.score ?? null,
						startedAt: event.startTime ?? null,
						finishedAt: event.finishedTimestamp ?? null,
						sport: slugSport ?? sportTag,
					}
				: null,
		};
	});
}

const DEFAULT_GAMMA_CACHE_MAX_ENTRIES = 25_000;

export interface GammaLiveGameClientConfig {
	readonly baseUrl?: string;
	readonly timeoutMs?: number;
	readonly fetchImpl?: typeof fetch;
	readonly now?: () => number;
	/** Maximum LRU entries per internal sport/period cache (default 25,000). */
	readonly maxCacheEntries?: number;
	/** Optional throttled hook for `/events?series_slug=` lifecycle-feed probe errors (bug.5345). */
	readonly onLifecycleFeedProbeError?: (event: {
		readonly seriesSlug: string;
		readonly reason: string;
		readonly status: number | null;
		readonly errorCount: number;
	}) => void;
}

export class GammaLiveGameClient {
	private readonly baseUrl: string;
	private readonly timeoutMs: number;
	private readonly fetchImpl: typeof fetch;
	private readonly now: () => number;
	private readonly maxCacheEntries: number;
	private readonly onLifecycleFeedProbeError?: GammaLiveGameClientConfig["onLifecycleFeedProbeError"];
	private readonly sportTagByCondition = new Map<string, string>();
	private readonly periodGatedByCondition = new Set<string>();
	private readonly periodGatedByEvent = new Set<string>();
	private readonly lifecycleFeedCache = new Map<
		string,
		{ value: GammaMarketLifecycleFeed; expiresAtMs: number }
	>();
	private readonly lifecycleFeedInFlight = new Map<
		string,
		Promise<GammaMarketLifecycleFeed>
	>();
	private readonly lifecycleFeedErrorLoggedAtMs = new Map<string, number>();
	private lifecycleFeedProbeErrorCount = 0;
	/** bug.5338: monotonic `_cb` nonce so CloudFront max-age=300 cannot serve stale reads. */
	private lastCacheBust = 0;

	constructor(config?: GammaLiveGameClientConfig) {
		this.baseUrl = config?.baseUrl ?? DEFAULT_GAMMA_BASE_URL;
		this.timeoutMs = config?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.fetchImpl = config?.fetchImpl ?? fetch;
		this.now = config?.now ?? Date.now;
		this.maxCacheEntries = Math.max(
			0,
			Math.floor(config?.maxCacheEntries ?? DEFAULT_GAMMA_CACHE_MAX_ENTRIES),
		);
		this.onLifecycleFeedProbeError = config?.onLifecycleFeedProbeError;
	}

	/** Total failed `/events?series_slug=` lifecycle-feed probes observed by this client. */
	get lifecycleFeedProbeErrors(): number {
		return this.lifecycleFeedProbeErrorCount;
	}

	private touchMap(map: Map<string, string>, key: string, value: string): void {
		if (this.maxCacheEntries <= 0) return;
		map.delete(key);
		map.set(key, value);
		while (map.size > this.maxCacheEntries) {
			const oldest = map.keys().next().value;
			if (oldest === undefined) break;
			map.delete(oldest);
		}
	}

	private getMap(map: Map<string, string>, key: string): string | undefined {
		const value = map.get(key);
		if (value !== undefined) {
			map.delete(key);
			map.set(key, value);
		}
		return value;
	}

	private touchSet(set: Set<string>, key: string): void {
		if (this.maxCacheEntries <= 0) return;
		set.delete(key);
		set.add(key);
		while (set.size > this.maxCacheEntries) {
			const oldest = set.values().next().value;
			if (oldest === undefined) break;
			set.delete(oldest);
		}
	}

	private hasSet(set: Set<string>, key: string): boolean {
		if (!set.has(key)) return false;
		set.delete(key);
		set.add(key);
		return true;
	}

	private cacheGameMetadata(
		cidKey: string,
		sportTag: string | null,
		requiresLivePeriod: boolean,
		eventSlug: string | null,
		forceOverwriteSportTag = false,
	): void {
		if (sportTag) {
			if (!this.sportTagByCondition.has(cidKey) || forceOverwriteSportTag) {
				this.touchMap(this.sportTagByCondition, cidKey, sportTag);
			} else {
				this.getMap(this.sportTagByCondition, cidKey);
			}
		}
		if (requiresLivePeriod) {
			this.touchSet(this.periodGatedByCondition, cidKey);
			if (eventSlug !== null) {
				this.touchSet(this.periodGatedByEvent, eventSlug);
			}
		}
	}

	private stampAndCache(
		game: GammaMarketGame,
		override?: {
			readonly sportTag: string | null;
			readonly requiresLivePeriod: boolean;
		},
	): GammaMarketGame {
		const cidKey = game.conditionId.toLowerCase();
		const sportTag = override?.sportTag ?? game.sportTag;
		const requiresLivePeriod =
			override?.requiresLivePeriod ?? game.requiresLivePeriod ?? false;
		this.cacheGameMetadata(
			cidKey,
			sportTag,
			requiresLivePeriod,
			game.eventSlug,
			override?.requiresLivePeriod === true,
		);
		const lifecycle = classifyGammaMarketLifecycle({
			closed: game.closed,
			ended: game.state?.ended,
			period: game.state?.period,
			live: null,
			startedAt: game.state?.startedAt,
			requiresLivePeriod,
			nowMs: this.now(),
		});
		const prevPhase = game.lifecyclePhase;
		const prevOpening = game.openingLive;
		const nextPhase =
			prevPhase === "live" && !requiresLivePeriod
				? prevPhase
				: lifecycle.lifecyclePhase;
		const nextOpening =
			nextPhase === "live" && !requiresLivePeriod
				? (prevOpening ?? lifecycle.openingLive)
				: lifecycle.openingLive;
		return {
			...game,
			sportTag,
			lifecyclePhase: nextPhase,
			requiresLivePeriod,
			openingLive: nextOpening,
		};
	}

	private async read(url: URL): Promise<GammaMarketGame[]> {
		return this.parseGames(await this.fetchJson(url));
	}

	/**
	 * One `/markets/keyset` page: `{ markets, next_cursor }`. A missing or empty
	 * cursor ends the list. Throws on a non-2xx or malformed reply.
	 */
	private async readKeyset(
		url: URL,
	): Promise<{ games: GammaMarketGame[]; nextCursor: string | null }> {
		const body = gammaKeysetPageSchema.parse(await this.fetchJson(url));
		return {
			games: this.parseGames(body.markets),
			nextCursor:
				typeof body.next_cursor === "string" && body.next_cursor.length > 0
					? body.next_cursor
					: null,
		};
	}

	private async fetchJson(url: URL): Promise<unknown> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), this.timeoutMs);
		try {
			const response = await this.fetchImpl(url.toString(), {
				signal: controller.signal,
				headers: { accept: "application/json" },
			});
			if (!response.ok) {
				throw new Error(`gamma_http_${response.status}`);
			}
			return await response.json();
		} finally {
			clearTimeout(timer);
		}
	}

	private parseGames(body: unknown): GammaMarketGame[] {
			const nowMs = this.now();
			const games = parseGammaMarketGames(body, {
				nowMs,
				resolveSport: ({ conditionId, eventSlug }) => {
					const cidKey = conditionId.toLowerCase();
					const cachedTag = this.getMap(this.sportTagByCondition, cidKey);
					const gated =
						this.hasSet(this.periodGatedByCondition, cidKey) ||
						(eventSlug !== null &&
							this.hasSet(this.periodGatedByEvent, eventSlug));
					return {
						...(cachedTag !== undefined
							? { sportTag: cachedTag }
							: gated
								? { sportTag: "soccer" }
								: {}),
						...(gated ? { requiresLivePeriod: true } : {}),
					};
				},
			});
			for (const game of games) {
				this.cacheGameMetadata(
					game.conditionId.toLowerCase(),
					game.sportTag,
					game.requiresLivePeriod === true,
					game.eventSlug,
				);
			}
			return games;
	}

	/** bug.5316: one request in flight per condition id; no TTL, nothing kept after it settles. */
	private readonly marketReadsInFlight = new Map<
		string,
		Promise<GammaMarketGame | null>
	>();

	private nextCacheBust(): string {
		this.lastCacheBust = Math.max(
			Math.max(0, Math.floor(this.now())),
			this.lastCacheBust + 1,
		);
		return String(this.lastCacheBust);
	}

	private touchLru<V>(map: Map<string, V>, key: string, value: V): void {
		if (this.maxCacheEntries <= 0) return;
		map.delete(key);
		map.set(key, value);
		while (map.size > this.maxCacheEntries) {
			const oldest = map.keys().next().value;
			if (oldest === undefined) break;
			map.delete(oldest);
		}
	}

	private getCachedLifecycleFeed(
		seriesSlug: string | null | undefined,
		nowMs: number,
	): GammaMarketLifecycleFeed | undefined {
		if (!seriesSlug) return undefined;
		const entry = this.lifecycleFeedCache.get(seriesSlug);
		if (!entry) return undefined;
		if (entry.expiresAtMs <= nowMs) {
			this.lifecycleFeedCache.delete(seriesSlug);
			return undefined;
		}
		this.touchLru(this.lifecycleFeedCache, seriesSlug, entry);
		return entry.value;
	}

	private setCachedLifecycleFeed(
		seriesSlug: string,
		value: GammaMarketLifecycleFeed,
		nowMs: number,
	): void {
		const ttl =
			value === "unknown"
				? LIFECYCLE_FEED_UNKNOWN_TTL_MS
				: LIFECYCLE_FEED_KNOWN_TTL_MS;
		this.touchLru(this.lifecycleFeedCache, seriesSlug, {
			value,
			expiresAtMs: nowMs + ttl,
		});
	}

	private recordLifecycleFeedProbeError(
		seriesSlug: string,
		error: unknown,
		nowMs: number,
	): void {
		this.lifecycleFeedProbeErrorCount += 1;
		if (!this.onLifecycleFeedProbeError) return;
		const lastLoggedAt = this.lifecycleFeedErrorLoggedAtMs.get(seriesSlug);
		if (
			lastLoggedAt !== undefined &&
			nowMs - lastLoggedAt < LIFECYCLE_FEED_PROBE_ERROR_LOG_EVERY_MS
		) {
			return;
		}
		this.touchLru(this.lifecycleFeedErrorLoggedAtMs, seriesSlug, nowMs);
		const raw = error instanceof Error ? error.message : String(error);
		const statusMatch = /^gamma_http_(\d+)$/.exec(raw);
		const status = statusMatch ? Number(statusMatch[1]) : null;
		this.onLifecycleFeedProbeError({
			seriesSlug,
			reason: status !== null ? `gamma_http_${status}` : raw || "unknown",
			status,
			errorCount: this.lifecycleFeedProbeErrorCount,
		});
	}

	/**
	 * Cached, single-flight, non-throwing probe for whether a Gamma `seriesSlug`
	 * emits live/final telemetry on closed past events (bug.5345). Omits `_cb`
	 * because historical closed rows are slow-changing and keep CDN caching.
	 */
	resolveSeriesLifecycleFeed(
		seriesSlug: string,
	): Promise<GammaMarketLifecycleFeed> {
		const key = seriesSlug.trim().toLowerCase();
		if (!key) return Promise.resolve("unknown");
		const cached = this.getCachedLifecycleFeed(key, this.now());
		if (cached !== undefined) return Promise.resolve(cached);
		const inFlight = this.lifecycleFeedInFlight.get(key);
		if (inFlight) return inFlight;
		const url = new URL("/events", this.baseUrl);
		url.searchParams.set("series_slug", key);
		url.searchParams.set("closed", "true");
		url.searchParams.set("limit", String(LIFECYCLE_FEED_CLOSED_LIMIT));
		url.searchParams.set("order", "startTime");
		url.searchParams.set("ascending", "false");
		const probe: Promise<GammaMarketLifecycleFeed> = this.fetchJson(url)
			.then((body) => {
				const events = GammaSeriesClosedEventsSchema.parse(body);
				const feed = classifySeriesLifecycleFeedFromEvents(events, this.now());
				this.setCachedLifecycleFeed(key, feed, this.now());
				return feed;
			})
			.catch((error: unknown) => {
				const nowMs = this.now();
				this.recordLifecycleFeedProbeError(key, error, nowMs);
				this.setCachedLifecycleFeed(key, "unknown", nowMs);
				return "unknown" as const;
			})
			.finally(() => {
				if (this.lifecycleFeedInFlight.get(key) === probe) {
					this.lifecycleFeedInFlight.delete(key);
				}
			});
		this.lifecycleFeedInFlight.set(key, probe);
		return probe;
	}

	/**
	 * The game state of one condition's market; null when Gamma has no such market.
	 * A caller that finds a read of the same condition in flight joins it (and calls
	 * `onJoin`): every lane of the process that polls one game shares one request. A
	 * failed read rejects every joiner and caches nothing.
	 */
	readMarket(
		conditionId: string,
		onJoin?: () => void,
	): Promise<GammaMarketGame | null> {
		const key = conditionId.toLowerCase();
		const inFlight = this.marketReadsInFlight.get(key);
		if (inFlight) {
			onJoin?.();
			return inFlight;
		}
		const url = new URL("/markets", this.baseUrl);
		url.searchParams.set("condition_ids", conditionId);
		// bug.5338: CloudFront serves `cache-control: public, max-age=300` and ignores
		// `Cache-Control: no-cache` request headers; `_cb` bypasses CDN caching while
		// keeping bug.5316 single-flight so joiners share one request and nonce.
		url.searchParams.set("_cb", this.nextCacheBust());
		const read: Promise<GammaMarketGame | null> = this.read(url)
			.then(async (games) => {
				const game =
					games.find((row) => row.conditionId.toLowerCase() === key) ?? null;
				if (!game?.seriesSlug) return game;
				const nowMs = this.now();
				const cachedFeed = this.getCachedLifecycleFeed(game.seriesSlug, nowMs);
				if (cachedFeed !== undefined) {
					return { ...game, lifecycleFeed: cachedFeed };
				}
				const startedAtMs = game.state?.startedAt
					? Date.parse(game.state.startedAt)
					: Number.NaN;
				if (
					game.lifecyclePhase === "pre_start" &&
					Number.isFinite(startedAtMs) &&
					startedAtMs <= nowMs
				) {
					const lifecycleFeed = await this.resolveSeriesLifecycleFeed(
						game.seriesSlug,
					);
					return { ...game, lifecycleFeed };
				}
				return game;
			})
			.finally(() => {
				if (this.marketReadsInFlight.get(key) === read)
					this.marketReadsInFlight.delete(key);
			});
		this.marketReadsInFlight.set(key, read);
		return read;
	}

	/**
	 * The market rows of these conditions, open and closed. Gamma's default
	 * list hides closed markets, so each batch of 50 ids asks `closed=false`,
	 * then `closed=true` only for the ids the first call did not return, and
	 * skips that call when it returned them all (bug.5289). `requests`, when
	 * given, counts every request sent, including one that throws.
	 */
	async readMarkets(
		conditionIds: readonly string[],
		requests?: { count: number },
	): Promise<GammaMarketGame[]> {
		const out: GammaMarketGame[] = [];
		const unique = [...new Set(conditionIds)];
		const ask = async (ids: readonly string[], closed: "false" | "true") => {
			const url = new URL("/markets", this.baseUrl);
			for (const id of ids) url.searchParams.append("condition_ids", id);
			url.searchParams.set("closed", closed);
			url.searchParams.set("limit", String(PAGE_LIMIT));
			// bug.5338: CloudFront serves `cache-control: public, max-age=300` and ignores
			// `Cache-Control: no-cache` request headers; `_cb` bypasses CDN per request.
			url.searchParams.set("_cb", this.nextCacheBust());
			if (requests) requests.count += 1;
			return this.read(url);
		};
		for (let i = 0; i < unique.length; i += 50) {
			const batch = unique.slice(i, i + 50);
			const open = await ask(batch, "false");
			out.push(...open);
			const seen = new Set(open.map((row) => row.conditionId.toLowerCase()));
			const missing = batch.filter((id) => !seen.has(id.toLowerCase()));
			if (missing.length > 0) out.push(...(await ask(missing, "true")));
		}
		return out;
	}

	/**
	 * Open NBA total lines whose end date (the game start) falls in the window,
	 * highest volume first, up to `TOTALS_MAX_PAGES` pages. Each NBA game lists
	 * about 30 total lines; the busiest line of every live game sits in the
	 * first pages.
	 */
	async listNbaTotals(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaMarketGame[]> {
		return this.listTagged(
			window,
			GAMMA_NBA_TAG_ID,
			"totals",
			TOTALS_MAX_PAGES,
		);
	}

	/**
	 * Open NBA moneylines and NBA total lines in the window (the canary's
	 * list). Both reads carry the NBA tag, so a busy multi-sport window cannot
	 * push an NBA game out of the 100-row moneyline page.
	 */
	async listMoneylinesAndNbaTotals(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaMarketGame[]> {
		const [moneylines, totals] = await Promise.all([
			this.listMoneylines(window, { tagId: GAMMA_NBA_TAG_ID }),
			this.listNbaTotals(window),
		]);
		return [...moneylines, ...totals];
	}

	/** Preserve each specialized selector's existing lists and report saturation. */
	async readSelectedUniverse(
		window: { endDateMin: Date; endDateMax: Date },
		kind:
			| "first_live_nba_moneyline"
			| "live_nba_moneyline_and_total"
			| "live_soccer_then_nba",
	): Promise<GammaSportsUniverse> {
		const truncatedByType: Record<string, number> = {};
		const moneylines = await this.listMoneylines(
			window,
			kind === "first_live_nba_moneyline" ? {} : { tagId: GAMMA_NBA_TAG_ID },
		);
		if (moneylines.length >= MONEYLINE_PAGE_LIMIT)
			truncatedByType["nba:moneyline"] = moneylines.length;
		const markets = moneylines.map((market) =>
			kind === "first_live_nba_moneyline"
				? market
				: this.stampAndCache(market, {
						sportTag: "nba",
						requiresLivePeriod: false,
					}),
		);
		if (kind !== "first_live_nba_moneyline") {
			const totals = await this.pageTagged(
				window,
				GAMMA_NBA_TAG_ID,
				"totals",
				TOTALS_MAX_PAGES,
			);
			if (totals.truncated) truncatedByType["nba:totals"] = totals.rows.length;
			markets.push(
				...totals.rows.map((market) =>
					this.stampAndCache(market, {
						sportTag: "nba",
						requiresLivePeriod: false,
					}),
				),
			);
		}
		if (kind === "live_soccer_then_nba") {
			for (const type of ["moneyline", "spreads"]) {
				const read = await this.pageTagged(
					window,
					GAMMA_SOCCER_TAG_ID,
					type,
					SOCCER_MAX_PAGES,
				);
				if (read.truncated)
					truncatedByType[`soccer:${type}`] = read.rows.length;
				markets.push(
					...read.rows.map((market) =>
						this.stampAndCache(market, {
							sportTag: "soccer",
							requiresLivePeriod: true,
						}),
					),
				);
			}
		}
		return { markets, truncatedByType, pageCapRows: PAGE_LIMIT };
	}

	/**
	 * Open markets of one Gamma tag and sports market type whose market end date
	 * falls in the window, highest volume first, up to `maxPages`.
	 */
	private async listTagged(
		window: { endDateMin: Date; endDateMax: Date },
		tagId: string | null,
		sportsMarketType: string,
		maxPages: number,
	): Promise<GammaMarketGame[]> {
		return (await this.pageTagged(window, tagId, sportsMarketType, maxPages))
			.rows;
	}

	/**
	 * `listTagged` plus whether the list reached `maxPages` with a full last
	 * page (more rows may exist past the bound).
	 */
	private async pageTagged(
		window: { endDateMin: Date; endDateMax: Date },
		tagId: string | null,
		sportsMarketType: string,
		maxPages: number,
	): Promise<{ rows: GammaMarketGame[]; truncated: boolean; pages: number }> {
		// Gamma refuses `/markets` offsets above 2,000 (HTTP 422 "offset too
		// large, use /markets/keyset"), so the universe pages by keyset cursor.
		const out: GammaMarketGame[] = [];
		let truncated = false;
		let cursor: string | null = null;
		let pages = 0;
		for (let page = 0; page < maxPages; page++) {
			const url = new URL("/markets/keyset", this.baseUrl);
			url.searchParams.set("sports_market_types", sportsMarketType);
			if (tagId !== null) url.searchParams.set("tag_id", tagId);
			url.searchParams.set("closed", "false");
			url.searchParams.set("end_date_min", window.endDateMin.toISOString());
			url.searchParams.set("end_date_max", window.endDateMax.toISOString());
			url.searchParams.set("order", "volumeNum");
			url.searchParams.set("ascending", "false");
			url.searchParams.set("limit", String(PAGE_LIMIT));
			if (cursor !== null) url.searchParams.set("after_cursor", cursor);
			const { games, nextCursor } = await this.readKeyset(url);
			pages++;
			out.push(...games);
			if (nextCursor === null || games.length === 0) break;
			if (page === maxPages - 1) truncated = true;
			cursor = nextCursor;
		}
		return { rows: out, truncated, pages };
	}

	/**
	 * The canary's list (task.1791071078): open soccer moneylines and spreads
	 * (every league, by the soccer tag, highest volume first, three pages each)
	 * plus NBA moneylines and totals, each row stamped with its sport tag.
	 */
	async listCanaryMarkets(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaMarketGame[]> {
		const [soccerMoneylines, soccerSpreads, nba] = await Promise.all([
			this.listTagged(
				window,
				GAMMA_SOCCER_TAG_ID,
				"moneyline",
				SOCCER_MAX_PAGES,
			),
			this.listTagged(window, GAMMA_SOCCER_TAG_ID, "spreads", SOCCER_MAX_PAGES),
			this.listMoneylinesAndNbaTotals(window),
		]);
		return [
			...[...soccerMoneylines, ...soccerSpreads].map((game) =>
				this.stampAndCache(game, {
					sportTag: "soccer",
					requiresLivePeriod: true,
				}),
			),
			...nba.map((game) =>
				this.stampAndCache(game, {
					sportTag: "nba",
					requiresLivePeriod: false,
				}),
			),
		];
	}

	/**
	 * The ranked universe's read (task.1791071081): every sport's open
	 * moneylines, spreads and totals in the window (untagged), plus the
	 * soccer-tagged moneylines and spreads, each list paged until Gamma runs
	 * out of rows or the safety bound (reported in `truncatedByType`).
	 * A soccer-tagged row carries `sportTag: "soccer"`, and so does every row
	 * of an event that has a soccer-tagged row (a soccer total, or a soccer
	 * market past the tagged list); every other row carries its event slug's
	 * league prefix (`nba`, `nhl`, ...). A condition read twice keeps its
	 * soccer-tagged row.
	 */
	async readSportsUniverse(window: {
		endDateMin: Date;
		endDateMax: Date;
	}): Promise<GammaSportsUniverse> {
		const { markets, truncatedByType, pageCapRows } =
			await this.readSportsUniverseBands(
				sportsUniverseBands(window, this.now()),
			);
		return { markets, truncatedByType, pageCapRows };
	}

	/**
	 * `readSportsUniverse` over explicit bands, with each row's band and the
	 * pages spent: the shared source (task.1791071173) reads one covering pair
	 * of bands and slices it per caller with `sliceSportsUniverse`.
	 */
	async readSportsUniverseBands(
		bands: SportsUniverseBands,
	): Promise<GammaSportsUniverseRead> {
		const band1Window = bands.band1;
		const band2Window = bands.band2;
		const lists = [
			{
				key: "soccer:moneyline",
				tag: GAMMA_SOCCER_TAG_ID,
				type: "moneyline",
				window: band1Window,
			},
			{
				key: "soccer:spreads",
				tag: GAMMA_SOCCER_TAG_ID,
				type: "spreads",
				window: band1Window,
			},
			...UNIVERSE_MARKET_TYPES.map((type) => ({
				key: `all:${type}`,
				tag: null,
				type,
				window: band1Window,
			})),
			{
				key: "all:moneyline:buffer7d",
				tag: null,
				type: "moneyline",
				window: band2Window,
			},
		];
		const reads = await Promise.all(
			lists.map((list) =>
				this.pageTagged(
					list.window,
					list.tag,
					list.type,
					GAMMA_UNIVERSE_MAX_PAGES,
				),
			),
		);
		const truncatedByType: Record<string, number> = {};
		reads.forEach((read, index) => {
			if (read.truncated) {
				truncatedByType[(lists[index] as { key: string }).key] =
					read.rows.length;
			}
		});
		const soccerRows = reads
			.filter((_, index) => lists[index]?.tag === GAMMA_SOCCER_TAG_ID)
			.flatMap((read) => read.rows);
		const soccerEvents = new Set(
			soccerRows
				.map((game) => game.eventSlug)
				.filter((slug): slug is string => slug !== null),
		);
		const out = new Map<string, GammaMarketGame>();
		const bandsOf = new Map<string, Set<1 | 2>>();
		reads.forEach((read, index) => {
			const band = lists[index]?.window === band2Window ? 2 : 1;
			for (const game of read.rows) {
				const listed = bandsOf.get(game.conditionId) ?? new Set<1 | 2>();
				listed.add(band);
				bandsOf.set(game.conditionId, listed);
			}
		});
		for (const game of soccerRows) {
			out.set(
				game.conditionId,
				this.stampAndCache(game, {
					sportTag: "soccer",
					requiresLivePeriod: true,
				}),
			);
		}
		reads.forEach((read, index) => {
			const list = lists[index];
			if (list?.tag !== null) return;
			for (const game of read.rows) {
				if (out.has(game.conditionId)) continue;
				const isSoccerEvent =
					game.eventSlug !== null && soccerEvents.has(game.eventSlug);
				out.set(
					game.conditionId,
					this.stampAndCache(game, {
						sportTag: isSoccerEvent
							? "soccer"
							: (game.eventSlug?.split("-")[0]?.trim().toLowerCase() ?? null),
						requiresLivePeriod: isSoccerEvent,
					}),
				);
			}
		});
		const dedupedMarkets = [...out.values()];
		// bug.5345: resolve distinct seriesSlug lifecycle feeds from deduped
		// non-closed, non-terminal rows only (zero redundant probes).
		const slugsToResolve = [
			...new Set(
				dedupedMarkets
					.filter(
						(game) =>
							game.closed !== true &&
							game.state?.ended !== true &&
							game.lifecyclePhase !== "terminal" &&
							typeof game.seriesSlug === "string" &&
							game.seriesSlug.length > 0,
					)
					.map((game) => game.seriesSlug as string),
			),
		];
		if (slugsToResolve.length > 0) {
			const resolvedFeeds = new Map<string, GammaMarketLifecycleFeed>();
			const nowMs = this.now();
			const uncached: string[] = [];
			for (const slug of slugsToResolve) {
				const cached = this.getCachedLifecycleFeed(slug, nowMs);
				if (cached !== undefined) resolvedFeeds.set(slug, cached);
				else uncached.push(slug);
			}
			for (
				let i = 0;
				i < uncached.length;
				i += LIFECYCLE_FEED_PROBE_CONCURRENCY
			) {
				const batch = uncached.slice(i, i + LIFECYCLE_FEED_PROBE_CONCURRENCY);
				const settled = await Promise.all(
					batch.map(
						async (slug) =>
							[slug, await this.resolveSeriesLifecycleFeed(slug)] as const,
					),
				);
				for (const [slug, feed] of settled) resolvedFeeds.set(slug, feed);
			}
			for (let i = 0; i < dedupedMarkets.length; i++) {
				const game = dedupedMarkets[i] as GammaMarketGame;
				const feed = game.seriesSlug
					? resolvedFeeds.get(game.seriesSlug)
					: undefined;
				if (feed !== undefined) {
					dedupedMarkets[i] = { ...game, lifecycleFeed: feed };
				}
			}
		}
		return {
			markets: dedupedMarkets,
			truncatedByType,
			pageCapRows: GAMMA_UNIVERSE_PAGE_CAP_ROWS,
			bands,
			bandsOf,
			pages: reads.reduce((sum, read) => sum + read.pages, 0),
		};
	}

	/**
	 * Open moneylines whose end date (the game start) falls in the window,
	 * optionally only one Gamma tag's (one bounded page either way).
	 */
	async listMoneylines(
		window: {
			endDateMin: Date;
			endDateMax: Date;
		},
		options: { tagId?: string } = {},
	): Promise<GammaMarketGame[]> {
		const url = new URL("/markets", this.baseUrl);
		url.searchParams.set("sports_market_types", "moneyline");
		if (options.tagId) url.searchParams.set("tag_id", options.tagId);
		url.searchParams.set("closed", "false");
		url.searchParams.set("end_date_min", window.endDateMin.toISOString());
		url.searchParams.set("end_date_max", window.endDateMax.toISOString());
		url.searchParams.set("limit", String(MONEYLINE_PAGE_LIMIT));
		return this.read(url);
	}
}
