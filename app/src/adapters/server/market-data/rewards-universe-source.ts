// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/rewards-universe-source`
 * Purpose: Read-only, rate-limit-safe reader for non-sports Polymarket
 *   Liquidity Rewards pools (daily weather events + Gamma active reward
 *   markets + CLOB `/sampling-markets`), enriched with live CLOB L2 `/book`
 *   depth and Data-API v2 `prices-history?interval=1d`, plus an active-slot
 *   single-flight Gamma `eventProbSum` reader (`task.1791071401`).
 * Scope: Public HTTP GET reads + Zod validation. Zero DB, zero auth. Bulk
 *   3-source universe scans stay CDN-cached (zero `_cb`); active-slot
 *   `createGammaEventProbSumReader` uses single-flight `_cb` (matching
 *   `bug.5338` because Gamma CloudFront serves `public, max-age=300`).
 *   Bounded concurrency (`<= 6`) and per-request timeouts.
 * Invariants:
 *   - RATE_LIMIT_SAFE — caps enrichment to `maxEnrichMarkets` (72) with at most
 *     6 concurrent fetches; never bursts Polymarket APIs.
 *   - FAIL_CLOSED_PARTIAL — malformed rows are dropped individually; partial
 *     upstream failures append explicit `warnings[]` instead of fabricating 0s.
 * Side-effects: HTTPS GET to gamma-api, clob, and data-api.polymarket.com.
 * Links: https://poly.cognidao.org/knowledge/liquidity-rewards-roadmap,
 *   https://poly.cognidao.org/knowledge/polymarket-liquidity-rewards-mm,
 *   work/items/task.1791071197
 * @public
 */

import type { PolyRewardsCandidateCategory } from "@cogni/poly-node-contracts";
import { z } from "zod";
import type {
	RewardsBookLevelPort,
	RewardsCandidatePort,
	RewardsPricePointPort,
	RewardsUniverseReadResult,
} from "@/features/rewards-scanner/server/rewards-scanner-service";
import { parseWeatherLocalDayWindow } from "./metar-weather-feed";

const DEFAULT_GAMMA_URL = "https://gamma-api.polymarket.com";
const DEFAULT_CLOB_URL = "https://clob.polymarket.com";
const DEFAULT_DATA_API_URL = "https://data-api.polymarket.com";
const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_MAX_ENRICH = 72;
const DEFAULT_CONCURRENCY = 4;
const GAMMA_HYDRATE_CHUNK_SIZE = 20;
export const GAMMA_DEAD_TAIL_MAX_ASK = 0.02;
const DEFAULT_EVENT_PROB_SUM_TTL_MS = 20_000;
const DEFAULT_EVENT_PROB_SUM_TIMEOUT_MS = 5_000;
const DEFAULT_EVENT_PROB_SUM_MAX_ENTRIES = 128;

const SPORTS_PREFIXES = [
	"nba-",
	"nfl-",
	"nhl-",
	"mlb-",
	"cbb-",
	"cwbb-",
	"cfb-",
	"wnba-",
	"mls-",
	"epl-",
	"ucl-",
	"lal-",
	"bun-",
	"sea-",
	"fl1-",
	"atp-",
	"wta-",
	"itf-",
	"ufc-",
	"cs2-",
	"lol-",
	"dota",
	"val-",
	"uae1-",
	"grc-",
	"isp-",
	"aze1-",
	"bel1-",
	"itsb-",
	"kxnba",
	"kxnfl",
	"kxnhl",
	"kxmlb",
] as const;

const SPORTS_TOKEN_RE =
	/\b(?:nba|nfl|nhl|mlb|mls|wnba|ncaa|ncaab|ncaaf|cfp|epl|ucl|ufc|pga|lpga|atp|wta|fifa|nfc|afc|pro football|premier league|champions league|la liga|bundesliga|serie a|ligue 1|super bowl|world series|stanley cup|nba finals|rookie of the year|mvp|heisman|ballon dor|ballon d or|world cup|formula 1|f1|grand prix|wimbledon|us open|french open|australian open|masters tournament|regular season|playoffs|national championship|counter strike|dota 2|league of legends|valorant)\b/;

const WEATHER_CATEGORY_RE =
	/\b(?:highest temperature|temperature in|rainfall|rain|snowfall|snow|precipitation|weather|fahrenheit|celsius)\b/;

const MACRO_POLITICS_CATEGORY_RE =
	/\b(?:fed|fomc|interest rate|inflation|cpi|gdp|election|president|presidential|senate|congress|cuba|iran|russia|ukraine|tariff|tariffs|supreme court|ceasefire|strike)\b/;

const CRYPTO_CATEGORY_RE =
	/\b(?:bitcoin|ethereum|btc|eth|solana|sol|xrp|dogecoin|satoshi|crypto)\b/;

const CULTURE_TECH_CATEGORY_RE =
	/\b(?:ai|openai|anthropic|gemini|h200|h100|box office|avengers|oscar|oscars|grammy|tweet|tweets)\b/;

const GammaRewardSchema = z
	.object({
		rewardsDailyRate: z.union([z.number(), z.string()]).nullish(),
	})
	.passthrough();

const GammaMarketSchema = z
	.object({
		conditionId: z.string().min(1),
		slug: z.string().nullish(),
		question: z.string().nullish(),
		groupItemTitle: z.string().nullish(),
		resolutionSource: z.string().nullish(),
		outcomes: z.string().nullish(),
		clobTokenIds: z.string().nullish(),
		closed: z.boolean().nullish(),
		acceptingOrders: z.boolean().nullish(),
		endDate: z.string().nullish(),
		bestBid: z.union([z.number(), z.string()]).nullish(),
		bestAsk: z.union([z.number(), z.string()]).nullish(),
		volume24hr: z.union([z.number(), z.string()]).nullish(),
		liquidityNum: z.union([z.number(), z.string()]).nullish(),
		liquidity: z.union([z.number(), z.string()]).nullish(),
		feesEnabled: z.boolean().nullish(),
		negRisk: z.boolean().nullish(),
		neg_risk: z.boolean().nullish(),
		sportsMarketType: z.string().nullish(),
		umaResolutionStatus: z.string().nullish(),
		umaResolutionStatuses: z.union([z.string(), z.array(z.string())]).nullish(),
		rewardsMaxSpread: z.union([z.number(), z.string()]).nullish(),
		rewardsMinSize: z.union([z.number(), z.string()]).nullish(),
		clobRewards: z.array(GammaRewardSchema).nullish(),
		events: z
			.array(
				z
					.object({
						slug: z.string().nullish(),
						title: z.string().nullish(),
						resolutionSource: z.string().nullish(),
					})
					.passthrough(),
			)
			.nullish(),
	})
	.passthrough();

const GammaEventSchema = z
	.object({
		slug: z.string().min(1),
		title: z.string().nullish(),
		endDate: z.string().nullish(),
		resolutionSource: z.string().nullish(),
		negRisk: z.boolean().nullish(),
		neg_risk: z.boolean().nullish(),
		markets: z.array(GammaMarketSchema).nullish(),
	})
	.passthrough();

const SamplingMarketSchema = z
	.object({
		condition_id: z.string().min(1),
		market_slug: z.string().nullish(),
		question: z.string().nullish(),
		closed: z.boolean().nullish(),
		accepting_orders: z.boolean().nullish(),
		end_date_iso: z.string().nullish(),
		fees_enabled: z.boolean().nullish(),
		tokens: z
			.array(
				z
					.object({
						token_id: z.string().min(1),
						outcome: z.string().nullish(),
					})
					.passthrough(),
			)
			.nullish(),
		rewards: z
			.object({
				min_size: z.union([z.number(), z.string()]).nullish(),
				max_spread: z.union([z.number(), z.string()]).nullish(),
				rates: z
					.array(
						z
							.object({
								rewards_daily_rate: z.union([z.number(), z.string()]).nullish(),
							})
							.passthrough(),
					)
					.nullish(),
			})
			.nullish(),
	})
	.passthrough();

const ClobBookLevelSchema = z.object({
	price: z.union([z.number(), z.string()]),
	size: z.union([z.number(), z.string()]),
});

const ClobBookSchema = z.object({
	bids: z.array(ClobBookLevelSchema).optional(),
	asks: z.array(ClobBookLevelSchema).optional(),
});

const DataApiPriceHistorySchema = z.object({
	data: z
		.array(
			z.object({
				timestamp: z.number().finite(),
				price: z.number().finite(),
			}),
		)
		.optional(),
});

export interface RawRewardSeed {
	readonly conditionId: string;
	readonly eventSlug: string;
	readonly marketSlug: string | null;
	readonly question: string;
	readonly category: PolyRewardsCandidateCategory;
	readonly isSports: boolean;
	readonly outcomes: readonly [string, string];
	readonly tokenIds: readonly [string, string];
	readonly dailyRateUsd: number;
	readonly maxSpreadCents: number;
	readonly minSizeShares: number;
	readonly feesEnabled: boolean | null;
	readonly closed: boolean | null;
	readonly endDateMs: number | null;
	readonly resolutionSource?: string | null;
	readonly groupItemTitle?: string | null;
	readonly negRisk?: boolean | null | undefined;
	readonly umaResolutionStatus?: string | null | undefined;
	readonly umaResolutionStatuses?: readonly string[] | null | undefined;
	readonly eventProbSum?: number | null | undefined;
	readonly gammaBestBid?: number | null;
	readonly gammaBestAsk?: number | null;
	readonly volume24hUsd: number | null;
	readonly liquidityUsd: number | null;
}

export type RewardsSeedSelector = (
	seeds: readonly RawRewardSeed[],
	options: {
		readonly maxEnrich: number;
		readonly nowMs: number;
		readonly samplingOnlyIds?: ReadonlySet<string> | undefined;
	},
) => RawRewardSeed[];

function defaultPassThroughSeeds(
	seeds: readonly RawRewardSeed[],
	options: { readonly maxEnrich: number },
): RawRewardSeed[] {
	const cap = Math.max(0, Math.floor(options.maxEnrich));
	if (cap === 0) return [];
	return seeds
		.slice()
		.sort((a, b) =>
			a.conditionId < b.conditionId
				? -1
				: a.conditionId > b.conditionId
					? 1
					: 0,
		)
		.slice(0, cap);
}

function toFiniteNumber(
	val: number | string | null | undefined,
): number | null {
	if (val === null || val === undefined) return null;
	if (typeof val === "string" && val.trim().length === 0) return null;
	const n = typeof val === "number" ? val : Number(val);
	return Number.isFinite(n) ? n : null;
}

function toNonNegativeNumber(
	val: number | string | null | undefined,
): number | null {
	const n = toFiniteNumber(val);
	return n !== null && n >= 0 ? n : null;
}

function parseUmaStatuses(
	raw: string | readonly string[] | null | undefined,
): readonly string[] | null {
	if (raw === null || raw === undefined) return null;
	let items: string[] = [];
	if (Array.isArray(raw)) {
		items = raw.filter((v): v is string => typeof v === "string");
	} else if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.length === 0) return null;
		if (trimmed.startsWith("[")) {
			try {
				const parsed: unknown = JSON.parse(trimmed);
				items = Array.isArray(parsed)
					? parsed.filter((v): v is string => typeof v === "string")
					: [trimmed];
			} catch {
				items = [trimmed];
			}
		} else {
			items = [trimmed];
		}
	}
	const normalized = [
		...new Set(items.map((s) => s.trim()).filter((s) => s.length > 0)),
	].sort();
	return normalized.length > 0 ? normalized : null;
}

/**
 * Maximum one-sided Gamma quote spread (`2¢`) permitted for tail-bracket
 * midpoint estimation in `computeGammaEventProbSum` (`task.1791071401`,
 * `task.1791071402`). Bounds worst-case per-bracket half-spread error to
 * `<= 0.01` (`< 1/3` of `0.03` `maxEventSumProb` tolerance) while recovering
 * `93/98` live NegRisk weather events where Polymarket omits `bestBid` on
 * dead/tail brackets.
 */
export const ONE_SIDED_TAIL_MAX_SPREAD = GAMMA_DEAD_TAIL_MAX_ASK;

type OptionalQuotePrice =
	| { readonly kind: "absent" }
	| { readonly kind: "invalid" }
	| { readonly kind: "present"; readonly value: number };

function parseOptionalQuotePrice(
	val: number | string | null | undefined,
): OptionalQuotePrice {
	if (val === null || val === undefined) return { kind: "absent" };
	if (typeof val === "number") {
		return Number.isFinite(val)
			? { kind: "present", value: val }
			: { kind: "invalid" };
	}
	const trimmed = val.trim();
	if (trimmed.length === 0) return { kind: "invalid" };
	const n = Number(trimmed);
	return Number.isFinite(n)
		? { kind: "present", value: n }
		: { kind: "invalid" };
}

export interface GammaEventProbSumMarketInput {
	readonly conditionId: string;
	readonly closed?: boolean | null | undefined;
	readonly acceptingOrders?: boolean | null | undefined;
	readonly negRisk?: boolean | null | undefined;
	readonly neg_risk?: boolean | null | undefined;
	readonly bestBid?: number | string | null | undefined;
	readonly bestAsk?: number | string | null | undefined;
}

export interface GammaEventProbSumEventInput {
	readonly negRisk?: boolean | null | undefined;
	readonly neg_risk?: boolean | null | undefined;
	readonly markets?: readonly GammaEventProbSumMarketInput[] | null | undefined;
}

/**
 * Compute Gamma NegRisk event probability sum over unique non-closed
 * `ev.markets` (`task.1791071401`, `task.1791071402`). Two-sided brackets add
 * `(bid + ask) / 2` for `0 <= bid <= ask <= 1`; bounded one-sided tail brackets
 * add `ask / 2` (`0 < ask <= GAMMA_DEAD_TAIL_MAX_ASK`) or `(bid + 1) / 2`
 * (`1 - GAMMA_DEAD_TAIL_MAX_ASK <= bid < 1`). Fails closed (`null`) on
 * `< 2` unique active markets, non-NegRisk events, `acceptingOrders === false`,
 * malformed strings (`""`, `"NaN"`), both-null quotes, wide one-sided quotes,
 * crossed quotes, or total `sum <= 0`.
 */
export function computeGammaEventProbSum(
	ev: GammaEventProbSumEventInput,
): number | null {
	const uniqueActive = new Map<string, GammaEventProbSumMarketInput>();
	for (const m of ev.markets ?? []) {
		if (m.closed === true) continue;
		const cid = m.conditionId.trim();
		if (cid.length === 0) continue;
		if (!uniqueActive.has(cid)) {
			uniqueActive.set(cid, m);
		}
	}
	if (uniqueActive.size < 2) return null;
	const activeList = [...uniqueActive.values()];
	const eventNegRisk = ev.negRisk === true || ev.neg_risk === true;
	const allActiveNegRisk = activeList.every(
		(m) => (m.negRisk ?? m.neg_risk) === true,
	);
	if (!eventNegRisk && !allActiveNegRisk) return null;

	let sum = 0;
	for (const m of activeList) {
		if (m.acceptingOrders === false) return null;
		const bid = parseOptionalQuotePrice(m.bestBid);
		const ask = parseOptionalQuotePrice(m.bestAsk);
		if (bid.kind === "invalid" || ask.kind === "invalid") return null;
		if (bid.kind === "present" && ask.kind === "present") {
			if (bid.value < 0 || ask.value > 1 || ask.value < bid.value) return null;
			sum += (bid.value + ask.value) / 2;
		} else if (bid.kind === "absent" && ask.kind === "present") {
			if (ask.value <= 0 || ask.value > GAMMA_DEAD_TAIL_MAX_ASK) {
				return null;
			}
			sum += ask.value / 2;
		} else if (bid.kind === "present" && ask.kind === "absent") {
			if (bid.value < 1 - GAMMA_DEAD_TAIL_MAX_ASK || bid.value >= 1) {
				return null;
			}
			sum += (bid.value + 1) / 2;
		} else {
			return null;
		}
	}
	return Number.isFinite(sum) && sum > 0 ? sum : null;
}

export interface GammaEventProbSumReading {
	readonly eventSumProb: number | null;
	readonly observedAtMs: number;
}

export interface GammaEventProbSumReader {
	read(eventSlug: string): Promise<GammaEventProbSumReading | null>;
}

export interface GammaEventProbSumReaderOptions {
	readonly fetchFn?: typeof fetch;
	readonly gammaBaseUrl?: string;
	readonly timeoutMs?: number;
	readonly ttlMs?: number;
	readonly maxEntries?: number;
	readonly now?: () => number;
	readonly cacheBust?: () => string;
}

/**
 * Active-slot single-flight, TTL-cached Gamma `/events?slug=...&_cb=...`
 * probability-sum reader (`task.1791071401`, `task.1791071402`). Bypasses
 * CloudFront `public, max-age=300` (matching `bug.5338`), anchors TTL strictly
 * to request start (`startedAtMs`), caches `{ eventSumProb: null, observedAtMs }`,
 * and returns `null` without caching on transport/schema/slug-miss failures.
 */
export function createGammaEventProbSumReader(
	options: GammaEventProbSumReaderOptions = {},
): GammaEventProbSumReader {
	const fetchFn = options.fetchFn ?? fetch;
	const gammaBaseUrl = options.gammaBaseUrl ?? DEFAULT_GAMMA_URL;
	const timeoutMs = Number.isFinite(options.timeoutMs)
		? Math.max(1, options.timeoutMs as number)
		: DEFAULT_EVENT_PROB_SUM_TIMEOUT_MS;
	const ttlMs = Number.isFinite(options.ttlMs)
		? Math.max(0, options.ttlMs as number)
		: DEFAULT_EVENT_PROB_SUM_TTL_MS;
	const maxEntries = Number.isFinite(options.maxEntries)
		? Math.max(1, Math.floor(options.maxEntries as number))
		: DEFAULT_EVENT_PROB_SUM_MAX_ENTRIES;
	const now = options.now ?? Date.now;
	let nonce = 0;
	const cacheBust =
		options.cacheBust ??
		(() => `${now().toString(36)}-${(++nonce).toString(36)}`);

	const cache = new Map<string, GammaEventProbSumReading>();
	const inFlight = new Map<string, Promise<GammaEventProbSumReading | null>>();

	const evictBeforeInsert = (atMs: number) => {
		for (const [key, entry] of cache) {
			if (atMs >= entry.observedAtMs + ttlMs) {
				cache.delete(key);
			}
		}
		while (cache.size >= maxEntries) {
			const oldestKey = cache.keys().next().value;
			if (oldestKey === undefined) break;
			cache.delete(oldestKey);
		}
	};

	return {
		async read(eventSlug: string): Promise<GammaEventProbSumReading | null> {
			const slug = eventSlug.trim().toLowerCase();
			if (slug.length === 0) return null;

			const cached = cache.get(slug);
			if (cached) {
				if (now() < cached.observedAtMs + ttlMs) {
					return cached;
				}
				cache.delete(slug);
			}

			const pending = inFlight.get(slug);
			if (pending) return pending;

			const startedAtMs = now();
			const url = `${gammaBaseUrl}/events?slug=${encodeURIComponent(slug)}&_cb=${encodeURIComponent(cacheBust())}`;
			const promise = (async (): Promise<GammaEventProbSumReading | null> => {
				try {
					const raw = await fetchJsonWithTimeout(fetchFn, url, timeoutMs);
					if (!Array.isArray(raw)) return null;
					let matched: z.infer<typeof GammaEventSchema> | null = null;
					for (const item of raw) {
						const parsed = GammaEventSchema.safeParse(item);
						if (
							parsed.success &&
							parsed.data.slug.trim().toLowerCase() === slug
						) {
							matched = parsed.data;
							break;
						}
					}
					if (!matched) return null;
					const reading: GammaEventProbSumReading = {
						eventSumProb: computeGammaEventProbSum(matched),
						observedAtMs: startedAtMs,
					};
					const finishedAtMs = now();
					if (ttlMs > 0 && finishedAtMs < startedAtMs + ttlMs) {
						cache.delete(slug);
						evictBeforeInsert(finishedAtMs);
						cache.set(slug, reading);
					}
					return reading;
				} catch {
					return null;
				} finally {
					inFlight.delete(slug);
				}
			})();
			inFlight.set(slug, promise);
			return promise;
		},
	};
}

function parseJsonStringTuple(
	raw: string | null | undefined,
): readonly [string, string] | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "string" &&
			parsed[0].length > 0 &&
			parsed[1].length > 0
		) {
			return [parsed[0], parsed[1]];
		}
	} catch {
		return null;
	}
	return null;
}

function normalizeTokenText(raw: string): string {
	return raw.toLowerCase().replace(/['’]+/g, "").replace(/[-_]+/g, " ");
}

export function isSportsMarket(
	eventSlug: string,
	marketSlug: string | null | undefined,
	question: string,
): boolean {
	const evLow = eventSlug.toLowerCase();
	const mkLow = (marketSlug ?? "").toLowerCase();
	if (
		SPORTS_PREFIXES.some(
			(prefix) => evLow.startsWith(prefix) || mkLow.startsWith(prefix),
		)
	) {
		return true;
	}
	const text = normalizeTokenText(
		`${eventSlug} ${marketSlug ?? ""} ${question}`,
	);
	return SPORTS_TOKEN_RE.test(text);
}

export function classifyCategory(
	eventSlug: string,
	question: string,
): PolyRewardsCandidateCategory {
	const text = normalizeTokenText(`${eventSlug} ${question}`);
	if (WEATHER_CATEGORY_RE.test(text)) {
		return "weather_daily";
	}
	if (MACRO_POLITICS_CATEGORY_RE.test(text)) {
		return "macro_politics";
	}
	if (CRYPTO_CATEGORY_RE.test(text)) {
		return "crypto";
	}
	if (CULTURE_TECH_CATEGORY_RE.test(text)) {
		return "culture_tech";
	}
	return "other";
}

async function fetchJsonWithTimeout(
	fetchFn: typeof fetch,
	url: string,
	timeoutMs: number,
): Promise<unknown> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchFn(url, {
			headers: { Accept: "application/json" },
			signal: controller.signal,
		});
		if (!res.ok) {
			throw new Error(`http_${res.status}`);
		}
		return await res.json();
	} finally {
		clearTimeout(timer);
	}
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<R[]> {
	if (items.length === 0) return [];
	const results: R[] = new Array(items.length);
	let cursor = 0;
	async function worker(): Promise<void> {
		while (true) {
			const idx = cursor;
			cursor += 1;
			if (idx >= items.length) return;
			results[idx] = await fn(items[idx] as T);
		}
	}
	const workerCount = Math.min(Math.max(1, Math.floor(limit)), items.length);
	const workers = Array.from({ length: workerCount }, () => worker());
	await Promise.all(workers);
	return results;
}

export function resolveEffectiveEndDateMs(
	gammaEndDateMs: number | null,
	resolutionSource?: string | null | undefined,
): number | null {
	return (
		parseWeatherLocalDayWindow(resolutionSource)?.dayEndUtcMs ?? gammaEndDateMs
	);
}

export interface RewardsUniverseSource {
	read(): Promise<RewardsUniverseReadResult>;
}

export interface RewardsUniverseSourceOptions {
	readonly fetchFn?: typeof fetch;
	readonly gammaBaseUrl?: string;
	readonly clobBaseUrl?: string;
	readonly dataApiBaseUrl?: string;
	readonly timeoutMs?: number;
	readonly maxEnrichMarkets?: number;
	readonly concurrency?: number;
	readonly now?: () => number;
	/** Pure selector injected from `selectors/rewards-ranker` v3 (`bootstrap/rewards-scanner.ts`). */
	readonly selectSeeds?: RewardsSeedSelector | undefined;
}

export function createRewardsUniverseSource(
	options: RewardsUniverseSourceOptions = {},
): RewardsUniverseSource {
	const fetchFn = options.fetchFn ?? fetch;
	const gammaBaseUrl = options.gammaBaseUrl ?? DEFAULT_GAMMA_URL;
	const clobBaseUrl = options.clobBaseUrl ?? DEFAULT_CLOB_URL;
	const dataApiBaseUrl = options.dataApiBaseUrl ?? DEFAULT_DATA_API_URL;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxEnrich = options.maxEnrichMarkets ?? DEFAULT_MAX_ENRICH;
	const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
	const now = options.now ?? Date.now;
	const selectSeeds = options.selectSeeds ?? defaultPassThroughSeeds;

	function parseGammaMarketSeed(
		raw: unknown,
		fallbackEventSlug?: string,
		fallbackEndDate?: string | null,
		fallbackResolutionSource?: string | null,
	): RawRewardSeed | null {
		const parsed = GammaMarketSchema.safeParse(raw);
		if (!parsed.success) return null;
		const m = parsed.data;
		if (m.closed === true || m.acceptingOrders === false) return null;
		const dailyRateUsd = (m.clobRewards ?? []).reduce(
			(sum, r) => sum + (toFiniteNumber(r.rewardsDailyRate) ?? 0),
			0,
		);
		const maxSpreadCents = toFiniteNumber(m.rewardsMaxSpread);
		const minSizeShares = toFiniteNumber(m.rewardsMinSize);
		if (
			dailyRateUsd <= 0 ||
			maxSpreadCents === null ||
			maxSpreadCents <= 0 ||
			minSizeShares === null ||
			minSizeShares <= 0
		) {
			return null;
		}
		const tokenIds = parseJsonStringTuple(m.clobTokenIds);
		const outcomes = parseJsonStringTuple(m.outcomes) ?? ["Yes", "No"];
		if (!tokenIds) return null;
		const eventSlug =
			m.events?.[0]?.slug?.trim() ||
			fallbackEventSlug?.trim() ||
			m.slug?.trim() ||
			"";
		if (!eventSlug) return null;
		const question =
			m.question?.trim() || m.groupItemTitle?.trim() || eventSlug;
		const endDateStr = m.endDate ?? fallbackEndDate ?? null;
		const parsedEndDateMs = endDateStr ? Date.parse(endDateStr) : Number.NaN;
		const resolutionSource =
			m.resolutionSource?.trim() ||
			m.events?.[0]?.resolutionSource?.trim() ||
			fallbackResolutionSource?.trim() ||
			null;
		const endDateMs = resolveEffectiveEndDateMs(
			Number.isFinite(parsedEndDateMs) ? parsedEndDateMs : null,
			resolutionSource,
		);
		const marketSlug = m.slug?.trim() || null;
		return {
			conditionId: m.conditionId,
			eventSlug,
			marketSlug,
			question,
			category: classifyCategory(eventSlug, question),
			isSports:
				Boolean(m.sportsMarketType?.trim()) ||
				isSportsMarket(eventSlug, marketSlug, question),
			outcomes,
			tokenIds,
			dailyRateUsd,
			maxSpreadCents,
			minSizeShares,
			feesEnabled: m.feesEnabled ?? null,
			closed: m.closed ?? null,
			endDateMs,
			resolutionSource,
			groupItemTitle: m.groupItemTitle?.trim() || null,
			negRisk: m.negRisk ?? m.neg_risk ?? null,
			umaResolutionStatus: m.umaResolutionStatus?.trim() || null,
			umaResolutionStatuses: parseUmaStatuses(m.umaResolutionStatuses),
			gammaBestBid: toFiniteNumber(m.bestBid),
			gammaBestAsk: toFiniteNumber(m.bestAsk),
			volume24hUsd: toNonNegativeNumber(m.volume24hr),
			liquidityUsd:
				toNonNegativeNumber(m.liquidityNum) ?? toNonNegativeNumber(m.liquidity),
		};
	}

	return {
		async read(): Promise<RewardsUniverseReadResult> {
			const warnings: string[] = [];
			let succeededSources = 0;

			// Source 1: Active daily weather events (primary uncrowded MM-A supply).
			const weatherPromise = (async (): Promise<Map<string, RawRewardSeed>> => {
				const local = new Map<string, RawRewardSeed>();
				const raw = await fetchJsonWithTimeout(
					fetchFn,
					`${gammaBaseUrl}/events?active=true&closed=false&limit=100&order=volume24hr&ascending=false&tag_slug=weather`,
					timeoutMs,
				);
				if (!Array.isArray(raw)) throw new Error("gamma_weather_not_array");
				for (const item of raw) {
					const evParsed = GammaEventSchema.safeParse(item);
					if (!evParsed.success) continue;
					const ev = evParsed.data;
					const eventProbSum = computeGammaEventProbSum(ev);
					for (const m of ev.markets ?? []) {
						const seed = parseGammaMarketSeed(
							m,
							ev.slug,
							ev.endDate ?? null,
							ev.resolutionSource ?? null,
						);
						if (seed) {
							local.set(seed.conditionId, { ...seed, eventProbSum });
						}
					}
				}
				return local;
			})();

			// Source 2: Top 200 active Gamma markets across two 100-row pages (Gamma caps limit=100).
			const gammaTopPromise = (async (): Promise<{
				seeds: Map<string, RawRewardSeed>;
				partialFailure: boolean;
			}> => {
				const local = new Map<string, RawRewardSeed>();
				const pageRes = await Promise.allSettled([
					fetchJsonWithTimeout(
						fetchFn,
						`${gammaBaseUrl}/markets?active=true&closed=false&limit=100&offset=0&order=volume24hr&ascending=false`,
						timeoutMs,
					),
					fetchJsonWithTimeout(
						fetchFn,
						`${gammaBaseUrl}/markets?active=true&closed=false&limit=100&offset=100&order=volume24hr&ascending=false`,
						timeoutMs,
					),
				]);
				let okPages = 0;
				for (const res of pageRes) {
					if (res.status !== "fulfilled" || !Array.isArray(res.value)) continue;
					okPages += 1;
					for (const item of res.value) {
						const seed = parseGammaMarketSeed(item);
						if (seed && !local.has(seed.conditionId)) {
							local.set(seed.conditionId, seed);
						}
					}
				}
				if (okPages === 0) throw new Error("gamma_markets_not_array");
				return { seeds: local, partialFailure: okPages < pageRes.length };
			})();

			// Source 3: CLOB /sampling-markets page 1 for lower-volume non-sports gems.
			const samplingPromise = (async (): Promise<
				Map<string, RawRewardSeed>
			> => {
				const local = new Map<string, RawRewardSeed>();
				const raw = await fetchJsonWithTimeout(
					fetchFn,
					`${clobBaseUrl}/sampling-markets`,
					timeoutMs,
				);
				const data =
					typeof raw === "object" &&
					raw !== null &&
					Array.isArray((raw as { data?: unknown }).data)
						? (raw as { data: unknown[] }).data
						: null;
				if (!data) throw new Error("sampling_markets_bad_shape");
				for (const item of data) {
					const parsed = SamplingMarketSchema.safeParse(item);
					if (!parsed.success) continue;
					const sm = parsed.data;
					if (sm.closed === true || sm.accepting_orders === false) continue;
					const dailyRateUsd = (sm.rewards?.rates ?? []).reduce(
						(sum, r) => sum + (toFiniteNumber(r.rewards_daily_rate) ?? 0),
						0,
					);
					const maxSpreadCents = toFiniteNumber(sm.rewards?.max_spread);
					const minSizeShares = toFiniteNumber(sm.rewards?.min_size);
					if (
						dailyRateUsd < 15 ||
						maxSpreadCents === null ||
						maxSpreadCents <= 0 ||
						minSizeShares === null ||
						minSizeShares <= 0 ||
						minSizeShares > 100
					) {
						continue;
					}
					const toks = sm.tokens ?? [];
					if (toks.length !== 2) continue;
					const t0 = toks[0];
					const t1 = toks[1];
					if (!t0 || !t1) continue;
					const slug = sm.market_slug?.trim() ?? "";
					if (!slug) continue;
					const question = sm.question?.trim() || slug;
					const endDateMs = sm.end_date_iso
						? Date.parse(sm.end_date_iso)
						: Number.NaN;
					local.set(sm.condition_id, {
						conditionId: sm.condition_id,
						eventSlug: slug,
						marketSlug: slug,
						question,
						category: classifyCategory(slug, question),
						isSports: isSportsMarket(slug, slug, question),
						outcomes: [t0.outcome?.trim() || "Yes", t1.outcome?.trim() || "No"],
						tokenIds: [t0.token_id, t1.token_id],
						dailyRateUsd,
						maxSpreadCents,
						minSizeShares,
						feesEnabled: sm.fees_enabled ?? null,
						closed: sm.closed ?? null,
						endDateMs: Number.isFinite(endDateMs) ? endDateMs : null,
						volume24hUsd: null,
						liquidityUsd: null,
					});
				}
				return local;
			})();

			const settled = await Promise.allSettled([
				weatherPromise,
				gammaTopPromise,
				samplingPromise,
			]);
			const names = [
				"gamma_weather",
				"gamma_markets",
				"clob_sampling",
			] as const;
			for (let i = 0; i < settled.length; i += 1) {
				const res = settled[i];
				if (res?.status === "fulfilled") {
					succeededSources += 1;
				} else {
					warnings.push(`${names[i]}_failed`);
				}
			}
			if (succeededSources === 0) {
				throw new Error("all_rewards_sources_failed");
			}

			// Deterministic priority merge: weather > gammaTop > sampling.
			const seeds = new Map<string, RawRewardSeed>();
			const samplingOnlyIds = new Set<string>();
			const weatherRes = settled[0];
			const gammaTopRes = settled[1];
			const samplingRes = settled[2];
			if (weatherRes?.status === "fulfilled") {
				for (const [cid, seed] of weatherRes.value) seeds.set(cid, seed);
			}
			if (gammaTopRes?.status === "fulfilled") {
				if (gammaTopRes.value.partialFailure) {
					warnings.push("gamma_markets_page_partial_failure");
				}
				for (const [cid, seed] of gammaTopRes.value.seeds) {
					if (!seeds.has(cid)) seeds.set(cid, seed);
				}
			}
			if (samplingRes?.status === "fulfilled") {
				for (const [cid, seed] of samplingRes.value) {
					if (!seeds.has(cid)) {
						seeds.set(cid, seed);
						samplingOnlyIds.add(cid);
					}
				}
			}

			// Pre-selection rules live in the injected pure selector (`rewards-ranker/v3`).
			const nowMs = now();
			let toEnrich = selectSeeds([...seeds.values()], {
				maxEnrich,
				nowMs,
				samplingOnlyIds,
			});

			// Hydrate parent eventSlug/volume/liquidity for sampling-only markets via Gamma condition_ids.
			const toHydrateIds = toEnrich
				.filter((s) => samplingOnlyIds.has(s.conditionId))
				.map((s) => s.conditionId);
			if (toHydrateIds.length > 0) {
				const chunks: string[][] = [];
				for (
					let i = 0;
					i < toHydrateIds.length;
					i += GAMMA_HYDRATE_CHUNK_SIZE
				) {
					chunks.push(toHydrateIds.slice(i, i + GAMMA_HYDRATE_CHUNK_SIZE));
				}
				const hydrated = new Map<
					string,
					{
						eventSlug: string | null;
						marketSlug: string | null;
						volume24hUsd: number | null;
						liquidityUsd: number | null;
						closed: boolean | null;
						acceptingOrders: boolean | null;
						resolutionSource: string | null;
						groupItemTitle: string | null;
						negRisk: boolean | null;
						sportsMarketType: string | null;
						umaResolutionStatus: string | null;
						umaResolutionStatuses: readonly string[] | null;
					}
				>();
				let hydrateFailures = 0;
				const chunkResults = await mapWithConcurrency(
					chunks,
					Math.min(concurrency, chunks.length),
					async (chunk) => {
						const q = chunk
							.map((cid) => `condition_ids=${encodeURIComponent(cid)}`)
							.join("&");
						try {
							const raw = await fetchJsonWithTimeout(
								fetchFn,
								`${gammaBaseUrl}/markets?${q}&limit=50`,
								timeoutMs,
							);
							if (!Array.isArray(raw)) return false;
							for (const item of raw) {
								const parsed = GammaMarketSchema.safeParse(item);
								if (!parsed.success) continue;
								const m = parsed.data;
								hydrated.set(m.conditionId, {
									eventSlug: m.events?.[0]?.slug?.trim() || null,
									marketSlug: m.slug?.trim() || null,
									volume24hUsd: toNonNegativeNumber(m.volume24hr),
									liquidityUsd:
										toNonNegativeNumber(m.liquidityNum) ??
										toNonNegativeNumber(m.liquidity),
									closed: m.closed ?? null,
									acceptingOrders: m.acceptingOrders ?? null,
									resolutionSource:
										m.resolutionSource?.trim() ||
										m.events?.[0]?.resolutionSource?.trim() ||
										null,
									groupItemTitle: m.groupItemTitle?.trim() || null,
									negRisk: m.negRisk ?? m.neg_risk ?? null,
									sportsMarketType: m.sportsMarketType?.trim() || null,
									umaResolutionStatus: m.umaResolutionStatus?.trim() || null,
									umaResolutionStatuses: parseUmaStatuses(
										m.umaResolutionStatuses,
									),
								});
							}
							return true;
						} catch {
							return false;
						}
					},
				);
				for (const ok of chunkResults) {
					if (!ok) hydrateFailures += 1;
				}
				if (hydrateFailures > 0) {
					warnings.push(
						`gamma_event_hydrate_partial_failures:${hydrateFailures}`,
					);
				}
				toEnrich = toEnrich
					.map((seed) => {
						const meta = hydrated.get(seed.conditionId);
						if (!meta) return seed;
						const nextEventSlug = meta.eventSlug ?? seed.eventSlug;
						const nextMarketSlug = seed.marketSlug ?? meta.marketSlug;
						const nextResolutionSource =
							seed.resolutionSource ?? meta.resolutionSource;
						return {
							...seed,
							eventSlug: nextEventSlug,
							marketSlug: nextMarketSlug,
							category: classifyCategory(nextEventSlug, seed.question),
							isSports:
								seed.isSports ||
								Boolean(meta.sportsMarketType?.trim()) ||
								isSportsMarket(nextEventSlug, nextMarketSlug, seed.question),
							closed: meta.closed ?? seed.closed,
							endDateMs: resolveEffectiveEndDateMs(
								seed.endDateMs,
								nextResolutionSource,
							),
							volume24hUsd: meta.volume24hUsd ?? seed.volume24hUsd,
							liquidityUsd: meta.liquidityUsd ?? seed.liquidityUsd,
							resolutionSource: nextResolutionSource,
							groupItemTitle: seed.groupItemTitle ?? meta.groupItemTitle,
							negRisk: seed.negRisk ?? meta.negRisk,
							umaResolutionStatus:
								seed.umaResolutionStatus ?? meta.umaResolutionStatus,
							umaResolutionStatuses:
								seed.umaResolutionStatuses ?? meta.umaResolutionStatuses,
						};
					})
					.filter((seed) => {
						const meta = hydrated.get(seed.conditionId);
						return (
							!seed.isSports &&
							seed.closed !== true &&
							meta?.acceptingOrders !== false
						);
					});
			}

			let bookFailures = 0;
			let historyFailures = 0;
			let scoredWithBookCount = 0;

			const candidates = await mapWithConcurrency(
				toEnrich,
				concurrency,
				async (seed): Promise<RewardsCandidatePort> => {
					const yesToken = seed.tokenIds[0];
					let bids: RewardsBookLevelPort[] = [];
					let asks: RewardsBookLevelPort[] = [];
					let priceHistory: RewardsPricePointPort[] = [];

					const [bookRes, histRes] = await Promise.allSettled([
						fetchJsonWithTimeout(
							fetchFn,
							`${clobBaseUrl}/book?token_id=${encodeURIComponent(yesToken)}`,
							timeoutMs,
						),
						fetchJsonWithTimeout(
							fetchFn,
							`${dataApiBaseUrl}/v2/prices-history?tokenId=${encodeURIComponent(yesToken)}&interval=1d`,
							timeoutMs,
						),
					]);

					if (bookRes.status === "fulfilled") {
						const parsed = ClobBookSchema.safeParse(bookRes.value);
						if (parsed.success) {
							bids = (parsed.data.bids ?? [])
								.map((lvl) => ({
									price: toFiniteNumber(lvl.price) ?? Number.NaN,
									size: toFiniteNumber(lvl.size) ?? Number.NaN,
								}))
								.filter(
									(lvl) =>
										Number.isFinite(lvl.price) &&
										Number.isFinite(lvl.size) &&
										lvl.size > 0,
								);
							asks = (parsed.data.asks ?? [])
								.map((lvl) => ({
									price: toFiniteNumber(lvl.price) ?? Number.NaN,
									size: toFiniteNumber(lvl.size) ?? Number.NaN,
								}))
								.filter(
									(lvl) =>
										Number.isFinite(lvl.price) &&
										Number.isFinite(lvl.size) &&
										lvl.size > 0,
								);
							if (bids.length > 0 && asks.length > 0) {
								scoredWithBookCount += 1;
							}
						} else {
							bookFailures += 1;
						}
					} else {
						bookFailures += 1;
					}

					if (histRes.status === "fulfilled") {
						const parsed = DataApiPriceHistorySchema.safeParse(histRes.value);
						if (parsed.success) {
							priceHistory = (parsed.data.data ?? []).map((pt) => ({
								tsMs: pt.timestamp * 1_000,
								price: pt.price,
							}));
						} else {
							historyFailures += 1;
						}
					} else {
						historyFailures += 1;
					}

					return {
						conditionId: seed.conditionId,
						eventSlug: seed.eventSlug,
						marketSlug: seed.marketSlug,
						question: seed.question,
						category: seed.category,
						isSports: seed.isSports,
						outcomes: seed.outcomes,
						tokenIds: seed.tokenIds,
						dailyRateUsd: seed.dailyRateUsd,
						maxSpreadCents: seed.maxSpreadCents,
						minSizeShares: seed.minSizeShares,
						feesEnabled: seed.feesEnabled,
						closed: seed.closed,
						endDateMs: seed.endDateMs,
						resolutionSource: seed.resolutionSource ?? null,
						groupItemTitle: seed.groupItemTitle ?? null,
						negRisk: seed.negRisk ?? null,
						umaResolutionStatus: seed.umaResolutionStatus ?? null,
						umaResolutionStatuses: seed.umaResolutionStatuses ?? null,
						eventProbSum: seed.eventProbSum ?? null,
						volume24hUsd: seed.volume24hUsd,
						liquidityUsd: seed.liquidityUsd,
						bids,
						asks,
						priceHistory,
					};
				},
			);

			if (bookFailures > 0) {
				warnings.push(`clob_book_partial_failures:${bookFailures}`);
			}
			if (historyFailures > 0) {
				warnings.push(`price_history_partial_failures:${historyFailures}`);
			}

			return {
				candidates,
				scannedCount: seeds.size,
				scoredWithBookCount,
				warnings,
			};
		},
	};
}
